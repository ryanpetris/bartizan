import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client';
import { dispatch, type Request } from '../src/transport';
import { serverOptions, isLoopback } from '../src/web/options';

test('the client uses the same JSON requests, responses and errors across transports', async () => {
  const received: Request[] = [];
  const api = createClient({
    onEvent: () => () => {},
    request: request => dispatch(JSON.parse(JSON.stringify(request)), (method, args) => {
      received.push({ ...request, args });
      if (method === 'capabilities') return { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc: false };
      if (method === 'profile-draft') return { token: 'draft' };
      if (method === 'answer') return args[1];
      throw new Error('Unsupported operation');
    }),
  });
  assert.equal((await api.capabilities()).embeddedBrowser, false);
  assert.equal((await api.profileDraft()).token, 'draft');
  assert.deepEqual(received[1].args, []);
  await api.answer('challenge', null);
  assert.deepEqual(received[2].args, ['challenge', null]);
  await assert.rejects(api.newBrowser('connection'), /Unsupported operation/);
  await assert.rejects(dispatch({ id: 0, method: 'input', args: 'bad' }, () => {}), /Invalid request/);
});

test('each paste is one ordered request bound to the terminal attempt', async () => {
  const received: Request[] = [];
  const api = createClient({
    onEvent: () => () => {},
    request: async request => {
      received.push(request);
      if (request.args[2] === 'stale') throw new Error('Terminal session is closed');
      return { id: request.id };
    },
  });
  const paste = '\u{1f642}'.repeat(600000);
  await Promise.all([api.input('id', paste, 'active'), api.input('id', 'x', 'active')]);
  assert.deepEqual(received.map(r => r.args), [['id', paste, 'active'], ['id', 'x', 'active']]);
  await assert.rejects(api.input('id', 'x', 'stale'), /Terminal input interrupted/);
});

test('validation errors include field names across the transport', async () => {
  const { z } = await import('zod');
  const reply = await dispatch({ id: 1, method: 'profile-save', args: [] }, () =>
    z.object({ host: z.string().min(1, 'Enter a host') }).parse({ host: '' }));
  assert.deepEqual(reply.fields, { host: 'Enter a host' });
});

test('server CLI defaults to loopback, accepts host and port, and validates arguments', () => {
  assert.deepEqual(serverOptions([]), { host: '127.0.0.1', port: 3000, config: undefined, allowRemote: false, help: undefined });
  assert.equal(serverOptions(['--host', '::1', '--port', '0']).port, 0);
  assert.equal(serverOptions(['--host', '0.0.0.0', '--allow-remote']).allowRemote, true);
  for (const port of ['-1', '65536', 'NaN', '3.5', '']) assert.throws(() => serverOptions(['--port', port]));
  assert.throws(() => serverOptions(['--unknown']));
  assert.throws(() => serverOptions(['--config=']), /requires a directory path/);
  assert.throws(() => serverOptions(['--config=a', '--config=b']), /only be specified once/);
  for (const host of ['127.0.0.1', '127.22.33.44', '::1']) assert.equal(isLoopback(host), true);
  for (const host of ['0.0.0.0', '::', '127.attacker.test', '127.0.0.999', '192.0.2.1']) assert.equal(isLoopback(host), false);
});

test('backend shutdown drains active work and rejects queued work', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createBackend } = await import('../src/backend/app');
  const directory = await mkdtemp(join(tmpdir(), 'bartizan-backend-test-'));
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let finished = false, closed = false, queuedRan = false;
  const backend = await createBackend({
    config: directory, helper: join(directory, 'askpass.cjs'),
    capabilities: { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc: false }, send: () => {},
    extend({ handle, serialize }) {
      handle('hold', () => serialize(async () => { started(); await held; finished = true; }));
      handle('queued', () => serialize(async () => { queuedRan = true; }));
      return { sync() {}, state: () => ({ workspaces: [], challenges: [] }), async closeConnection() {}, answer: () => false, replay() {}, close() { assert.equal(finished, true); closed = true; } };
    },
  });
  try {
    await assert.rejects(backend.request('new-application', ['connection', 'vscode']), /Unsupported operation/);
    await assert.rejects(backend.request('helper-message', ['connection', { type: 'applications.launch', launchId: 'one', application: 'vscode' }]), /sessions.refresh/);
    const active = backend.request('hold', []);
    await entered;
    const queued = assert.rejects(backend.request('queued', []), /Backend is closed/);
    const closing = backend.close();
    assert.equal(closed, false);
    release();
    await Promise.all([active, queued, closing]);
    assert.equal(closed, true);
    assert.equal(queuedRan, false);
  } finally { release(); await backend.close(); await rm(directory, { recursive: true, force: true }); }
});

test('state reuses redacted profiles until a successful configuration change', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createBackend } = await import('../src/backend/app');
  const directory = await mkdtemp(join(tmpdir(), 'bartizan-state-'));
  const file = join(directory, 'profiles/test.yaml');
  const backend = await createBackend({
    config: directory, helper: '', send() {},
    capabilities: { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc: false },
  });
  try {
    const initial = backend.state();
    await mkdir(join(directory, 'profiles'));
    await writeFile(file, 'auth:\n  password: {literal: sample}\n');
    await backend.request('reload-config', []);
    const { profiles } = backend.state();
    assert.notEqual(profiles, initial.profiles);
    assert.deepEqual(profiles[0].spec.auth?.password, { literal: true });
    assert.equal(backend.state().profiles, profiles);
    await writeFile(file, 'version: [');
    await assert.rejects(backend.request('reload-config', []));
    assert.equal(backend.state().profiles, profiles);
  } finally { await backend.close(); await rm(directory, { recursive: true, force: true }); }
});

test('saved tab summaries omit commands and VNC secrets and respect desktop capabilities', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createBackend } = await import('../src/backend/app');
  const { writeProfiles } = await import('./config-fixture');
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-tabs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeProfiles(directory, { demo: [
    'default_tab: desktop',
    'tabs:',
    '  desktop: {type: vnc, password: {literal: private-password}}',
    '  monitor: {type: terminal, command: private-command}',
  ].join('\n') });
  for (const vnc of [true, false]) {
    const backend = await createBackend({ config: directory, helper: '', send() {},
      capabilities: { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc } });
    try {
      const draft = await backend.request('profile-draft', ['demo']);
      assert.doesNotMatch(JSON.stringify([draft, backend.snapshot()]), /private-/);
      const profile = backend.state().profiles[0];
      assert.equal(profile.default_tab, vnc ? 'desktop' : undefined);
      assert.deepEqual(profile.tabs?.map(tab => tab.name), vnc ? ['desktop', 'monitor'] : ['monitor']);
      await assert.rejects(backend.request('connect', [{ profileId: 'demo', tab: vnc ? 'missing' : 'desktop' }]), /unavailable/);
    } finally { await backend.close(); }
  }
});
