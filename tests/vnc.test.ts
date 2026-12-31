import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { connectionFixture } from './connection-fixture';
import { VncController, vncDestinationSchema } from '../src/main/vnc';
import { SshConnection } from '../src/main/ssh-connection';
import { Sessions } from '../src/main/sessions';
import { createClient } from '../src/client';
import { createBackend } from '../src/backend/app';
import { vncLimits, type Event } from '../src/shared';
import type { Challenges } from '../src/main/challenges';

const transport = Object.assign(Object.create(SshConnection.prototype), { connected: true, stop: async () => {} }) as SshConnection;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function pipes(t: TestContext) {
  const children: ReturnType<typeof makeChild>[] = [], calls: { file: string; args: string[]; options: unknown }[] = [];
  const makeChild = () => {
    const inputs: Buffer[] = [], callbacks: (() => void)[] = [];
    const child = Object.assign(new EventEmitter(), {
      stdin: new Writable({ write(data, _encoding, callback) { inputs.push(data); callbacks.push(callback); } }),
      stdout: new PassThrough({ highWaterMark: vncLimits.chunk }), stderr: new PassThrough(),
      killed: 0, close() { this.killed++; return true; }, inputs, callbacks,
    });
    return child;
  };
  t.mock.method(transport, 'open', () => {
    const child = makeChild(); children.push(child);
    queueMicrotask(() => child.emit('open'));
    return child;
  });
  t.after(() => { for (const child of children) { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); for (const callback of child.callbacks) callback(); } });
  return { children, calls };
}

function viewer(t: TestContext) {
  const mocked = pipes(t), { connection } = connectionFixture();
  const vnc = new VncController(connection, { host: 'localhost', port: 5900 });
  connection.vncs.set(vnc.info.id, vnc);
  vnc.start(transport);
  t.after(() => vnc.close());
  return { ...mocked, connection, vnc, child: mocked.children[0] };
}

test('VNC validates destinations without DNS', () => {
  assert.deepEqual(vncDestinationSchema.parse({}), { host: 'localhost', port: 5900 });
  for (const host of ['localhost', 'vnc.example.invalid', '192.0.2.10', '::1', '2001:db8::1', 'fe80::1%eth0']) {
    assert.equal(vncDestinationSchema.parse({ host }).host, host);
  }
  assert.equal(vncDestinationSchema.parse({ host: '[::1]' }).host, '::1');
  const international = vncDestinationSchema.parse({ host: 'bücher.invalid' });
  assert.equal(international.host, 'bücher.invalid');
  for (const host of ['', '-option', 'host:5900', 'host/name', 'user@host', 'host\nname', 'host;command', '[::1', '[::1]:5900', '1.2.3.999']) {
    assert.throws(() => vncDestinationSchema.parse({ host }), host);
  }
});

test('pull reads bound output and cleanup releases pending reads and stream listeners', async t => {
  const { vnc, child } = viewer(t);
  const attempt = vnc.info.attempt;
  const pending = vnc.read(attempt);
  assert.throws(() => vnc.read(attempt), /already pending/);
  child.stdout.write(Buffer.alloc(vncLimits.chunk, 255));
  assert.equal((await pending)!.byteLength, vncLimits.chunk);
  const producer = Readable.from(Array.from({ length: 20 }, () => Buffer.alloc(vncLimits.chunk, 42)));
  child.stdout.once('finish', () => { child.emit('close', 0); });
  producer.pipe(child.stdout);
  await tick();
  assert.ok(child.stdout.readableLength <= vncLimits.chunk);
  assert.equal(child.stdout.listenerCount('data'), 0);
  for (let i = 0; i < 20; i++) {
    const data = await vnc.read(attempt);
    assert.ok(data && data.byteLength <= vncLimits.chunk);
    assert.equal(data[0], 42);
  }
  assert.equal(await vnc.read(attempt), null);
  assert.equal(child.stdout.listenerCount('readable'), 0);
  vnc.start(transport);
  const replacement = vnc.read(vnc.info.attempt);
  assert.throws(() => vnc.read(attempt), /no longer current/);
  vnc.stop();
  assert.equal(await replacement, null);
  assert.equal(child.stdout.listenerCount('readable'), 0);
});

test('stdout EOF waits for process closure and does not deadlock a pending read', async t => {
  const { vnc, child } = viewer(t);
  const pending = vnc.read(vnc.info.attempt);
  let settled = false;
  void pending.then(() => { settled = true; });
  child.stdout.end(); await tick();
  assert.equal(settled, false);
  child.emit('exit', 0); await tick();
  assert.equal(settled, false);
  child.emit('close', 0);
  assert.equal(await pending, null);
  assert.equal(vnc.info.status, 'closed');
  assert.equal(vnc.reconnectOnConnect, false);
});

test('writes own their bytes, bound individual writes and reject stale attempts', async t => {
  const { vnc, child } = viewer(t);
  const attempt = vnc.info.attempt, source = Uint8Array.from([255, 0, 128]);
  const write = vnc.write(attempt, source);
  source.fill(1);
  assert.deepEqual(child.inputs[0], Buffer.from([255, 0, 128]));
  child.callbacks.shift()!(); await write;
  await assert.rejects(vnc.write(attempt, new Uint8Array(vncLimits.chunk + 1)), /limit exceeded/);
  assert.equal(vnc.info.status, 'closed');
  assert.equal(child.killed, 1);
  for (const callback of child.callbacks) callback();
  vnc.start(transport);
  await assert.rejects(vnc.write(attempt, Uint8Array.of(1)), /no longer current/);
  const reading = vnc.read(vnc.info.attempt);
  vnc.close();
  assert.equal(await reading, null);
  assert.equal(vnc.connection.vncs.size, 0);
});

test('the desktop client uses the binary transport for VNC', async () => {
  const bytes = Uint8Array.of(255, 0, 128);
  const api = createClient({
    request: async () => assert.fail('Unexpected JSON request'), onEvent: () => () => {},
    readVnc: async () => bytes,
    writeVnc: async (...args) => { assert.deepEqual(args, [...ids, bytes]); },
  });
  const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
  assert.deepEqual(await api.readVnc(...ids), bytes);
  await api.writeVnc(...ids, bytes);
  const web = createClient({ request: async request => ({ id: request.id }), onEvent: () => () => {} });
  await assert.rejects(web.readVnc(...ids), /desktop/);
  await assert.rejects(web.writeVnc(...ids, bytes), /desktop/);
});

test('backend enforces desktop capability, session ownership and separate binary delivery', async t => {
  const mocked = pipes(t);
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-vnc-'));
  const { connection, configuration } = connectionFixture();
  const sessions = new Sessions({} as Challenges, () => {}, () => {}, () => {}, configuration);
  connection.info.id = randomUUID();
  connection.info.status = 'connected';
  (connection as unknown as { transport: SshConnection }).transport = transport;
  sessions.entries.set(connection.info.id, connection);
  const events: Event[] = [];
  let owned!: Sessions;
  const backend = await createBackend({
    config: directory,
    capabilities: { embeddedBrowser: false, externalBrowser: false, nativeFilePicker: false, vnc: true },
    send: event => events.push(event), extend({ sessions }) {
      owned = sessions; sessions.entries.set(connection.info.id, connection);
      return { state: () => ({ workspaces: [], challenges: [] }), answer: () => false, replay() {}, close() {} };
    },
  });
  try {
    const id = await backend.request('new-vnc', [connection.info.id]) as string;
    const vnc = sessions.vnc(connection.info.id, id), attempt = vnc.info.attempt;
    assert.throws(() => sessions.vnc(randomUUID(), id), /Unknown connection/);
    assert.throws(() => sessions.vnc(connection.info.id, randomUUID()), /does not belong/);
    const reading = backend.readVnc(connection.info.id, id, attempt);
    mocked.children[0].stdout.write(Buffer.from([255, 0, 128]));
    assert.deepEqual(await reading, Uint8Array.from([255, 0, 128]));
    assert.equal(backend.state().capabilities.vnc, true);
    assert.equal(backend.state().vncs[0].id, id);
    assert.equal(events.filter(event => event.type === 'data').length, 0);
    await assert.rejects(backend.request('vnc-read', [connection.info.id, id, attempt]), /Unsupported operation/);
    await backend.request('stop-vnc', [connection.info.id, id, randomUUID()]);
    assert.notEqual(vnc.info.status, 'closed');
    const pending = backend.readVnc(connection.info.id, id, attempt);
    backend.detach('desktop');
    assert.equal(await pending, null);
    assert.equal(vnc.reconnectOnConnect, false);
    await backend.request('close-vnc', [connection.info.id, id]);
    assert.equal(backend.state().vncs.length, 0);
  } finally {
    owned.entries.clear(); sessions.entries.clear();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
  const webDirectory = mkdtempSync(join(tmpdir(), 'bartizan-vnc-web-'));
  const web = await createBackend({ config: webDirectory, capabilities: { embeddedBrowser: false, externalBrowser: false, nativeFilePicker: false, vnc: false }, send() {} });
  try {
    assert.equal(web.state().capabilities.vnc, false);
    for (const method of ['new-vnc', 'reconnect-vnc', 'close-vnc', 'stop-vnc']) await assert.rejects(web.request(method, [randomUUID(), randomUUID(), randomUUID()]), /desktop/);
    assert.throws(() => web.readVnc(randomUUID(), randomUUID(), randomUUID()), /desktop/);
    assert.throws(() => web.writeVnc(randomUUID(), randomUUID(), randomUUID(), Uint8Array.of(1)), /desktop/);
  } finally { await web.close(); rmSync(webDirectory, { recursive: true, force: true }); }
});
