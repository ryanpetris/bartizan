import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client';
import { dispatch, type Request } from '../src/transport';
import { startCore, state, writeProfiles } from './config-fixture';

test('the client uses the same JSON requests, responses and errors across transports', async () => {
  const received: Request[] = [];
  const api = createClient({
    onEvent: () => () => {},
    request: request => dispatch(JSON.parse(JSON.stringify(request)), (method, args) => {
      received.push({ ...request, args });
      if (method === 'capabilities') return { embeddedBrowser: false, localFiles: false, externalBrowser: false, vnc: false };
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
    config: directory,
    capabilities: { embeddedBrowser: false, localFiles: false, externalBrowser: false, vnc: false }, send: () => {},
    extend({ handle, serialize }) {
      handle('hold', () => serialize(async () => { started(); await held; finished = true; }));
      handle('queued', () => serialize(async () => { queuedRan = true; }));
      return { state: () => ({ workspaces: [], challenges: [] }), answer: () => false, replay() {}, close() { assert.equal(finished, true); closed = true; } };
    },
  });
  try {
    await assert.rejects(backend.request('new-application', ['connection', 'vscode']), /Unsupported operation/);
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

test('a failed reload preserves the last redacted profiles', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createBackend } = await import('../src/backend/app');
  const directory = await mkdtemp(join(tmpdir(), 'bartizan-state-'));
  const file = join(directory, 'profiles/test.yaml');
  const backend = await createBackend({
    config: directory, send() {},
    capabilities: { embeddedBrowser: false, localFiles: false, externalBrowser: false, vnc: false },
  });
  try {
    const initial = backend.state();
    await mkdir(join(directory, 'profiles'));
    await writeFile(file, 'auth:\n  password: {literal: sample}\n');
    await backend.request('reload-config', []);
    const { profiles } = backend.state();
    assert.deepEqual(initial.profiles, []);
    assert.deepEqual(profiles[0].spec.auth?.password, { literal: true });
    assert.equal(backend.state().profiles, profiles);
    await writeFile(file, 'version: [');
    await assert.rejects(backend.request('reload-config', []));
    assert.deepEqual(backend.state().profiles, profiles);
    assert.match(backend.state().configError!, /test\.yaml/);
  } finally { await backend.close(); await rm(directory, { recursive: true, force: true }); }
});

test('saved tab summaries omit commands and VNC secrets and respect desktop capabilities', async t => {
  for (const desktop of [true, false]) {
    const { root, core } = await startCore(t, desktop);
    writeProfiles(root, { demo: [
      'host: example.invalid',
      'default_tab: desktop',
      'tabs:',
      '  desktop: {type: vnc, password: {literal: private-password}}',
      '  monitor: {type: terminal, command: private-command}',
    ].join('\n') });
    await core.request('reload-config');
    const draft = await core.request('profile-draft', ['demo']);
    assert.doesNotMatch(JSON.stringify([draft, await core.snapshot()]), /private-/);
    const profile = (await state(core)).profiles[0];
    assert.equal(profile.default_tab, desktop ? 'desktop' : undefined);
    assert.deepEqual(profile.tabs?.map(tab => tab.name), desktop ? ['desktop', 'monitor'] : ['monitor']);
    await assert.rejects(core.request('connect', [{ profileId: 'demo', tab: desktop ? 'missing' : 'desktop' }]), /unavailable/);
  }
});

test('web clients cannot access local files or desktop operations', async t => {
  const { root, core } = await startCore(t, false);
  await assert.rejects(core.request('file', [null, { action: 'list', path: root }]), /desktop/);
  for (const method of ['application-start', 'application-stop', 'application-respond', 'application-retry', 'application-navigation', 'transfer-queue', 'transfer-download', 'transfer-report', 'transfer-save', 'browser-tabs']) {
    await assert.rejects(core.request(method), /Unsupported operation/);
  }
});
