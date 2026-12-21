import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client';
import { dispatch, maxRequestBytes, maxTerminalInputChunk, type Request, type Transport } from '../src/transport';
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

const terminalId = '00000000-0000-4000-8000-000000000001';
const firstAttempt = '00000000-0000-4000-8000-000000000002';
const secondAttempt = '00000000-0000-4000-8000-000000000003';
function terminalClient(request: Transport['request'], captureRequest?: Transport['captureRequest']) {
  return createClient({ request, captureRequest, onEvent: () => () => {} });
}

test('terminal input bounds encoded requests and keeps paste bytes ahead of later keystrokes', async () => {
  const received: Request[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const api = terminalClient(async request => {
    received.push(request);
    if (received.length === 1) await held;
    return { id: request.id, result: firstAttempt };
  });
  const data = '\x1b[200~' + '\0'.repeat(maxTerminalInputChunk - 7) + '\u{1f642}' + '\0'.repeat(maxTerminalInputChunk) + '\x1b[201~';
  const paste = api.input(terminalId, data);
  const typing = api.input(terminalId, 'xy');
  assert.equal(received.length, 1);
  release();
  await Promise.all([paste, typing]);
  assert.ok(received.length > 2);
  assert.ok(received.every(request => Buffer.byteLength(JSON.stringify(request)) <= maxRequestBytes));
  assert.equal(received[0].args[2], undefined);
  assert.ok(received.slice(1).every(request => request.args[2] === firstAttempt));
  assert.deepEqual(Buffer.concat(received.map(request => Buffer.from(request.args[1] as string))), Buffer.from(data + 'xy'));
});

test('ordinary keystrokes do not wait for earlier acknowledgements', async () => {
  const received: Request[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const api = terminalClient(async request => {
    received.push(request);
    await held;
    return { id: request.id, result: firstAttempt };
  });
  const writes = ['x', 'y'].map(data => api.input(terminalId, data));
  assert.deepEqual(received.map(request => request.args[1]), ['x', 'y']);
  release();
  await Promise.all(writes);
});

test('a paste cannot continue on a replacement socket', async () => {
  const received: [number, unknown][] = [];
  let socket = 0, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const capture = () => {
    const current = socket;
    return async (request: Request) => {
      if (current !== socket) throw new Error('Socket closed');
      received.push([current, request.args[1]]);
      if (current === 0) await held;
      return { id: request.id, result: firstAttempt };
    };
  };
  const api = terminalClient(request => capture()(request), capture);
  const first = 'x'.repeat(maxTerminalInputChunk);
  const paste = assert.rejects(api.input(terminalId, first + 'remainder'), /Terminal input interrupted/);
  const queued = assert.rejects(api.input(terminalId, 'queued key'), /Terminal input interrupted/);
  socket++;
  release();
  await Promise.all([paste, queued]);
  await api.input(terminalId, 'new key');
  assert.deepEqual(received, [[0, first], [1, 'new key']]);
});

test('a paste and queued input keep the original PTY attempt after it changes', async () => {
  let attempt = firstAttempt, release!: () => void;
  const received: unknown[] = [];
  const held = new Promise<void>(resolve => { release = resolve; });
  const api = terminalClient(async request => {
    const current = attempt;
    if (request.args[2] !== current) return { id: request.id, error: 'Terminal session is closed' };
    received.push(request.args[1]);
    if (current === firstAttempt) await held;
    return { id: request.id, result: current };
  });
  const first = 'x'.repeat(maxTerminalInputChunk);
  const paste = assert.rejects(api.input(terminalId, first + 'remainder', firstAttempt), /Terminal input interrupted/);
  const queued = assert.rejects(api.input(terminalId, 'queued key', firstAttempt), /Terminal input interrupted/);
  attempt = secondAttempt;
  await api.input(terminalId, 'new key', secondAttempt);
  release();
  await Promise.all([paste, queued]);
  await assert.rejects(api.input(terminalId, 'stale first chunk', firstAttempt), /Terminal input interrupted/);
  assert.deepEqual(received, [first, 'new key']);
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
    directory, config: directory, helper: join(directory, 'askpass.cjs'),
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
  const file = join(directory, 'profiles/test.toml');
  const backend = await createBackend({
    directory, config: directory, helper: '', send() {},
    capabilities: { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc: false },
  });
  try {
    const initial = backend.state();
    await mkdir(join(directory, 'profiles'));
    await writeFile(file, 'auth.password = {source = "literal", value = "sample"}\n');
    await backend.request('reload-config', []);
    const { profiles } = backend.state();
    assert.notEqual(profiles, initial.profiles);
    assert.deepEqual(profiles[0].spec.auth?.password, { source: 'literal' });
    assert.equal(backend.state().profiles, profiles);
    await writeFile(file, 'version = [');
    await assert.rejects(backend.request('reload-config', []));
    assert.equal(backend.state().profiles, profiles);
  } finally { await backend.close(); await rm(directory, { recursive: true, force: true }); }
});
