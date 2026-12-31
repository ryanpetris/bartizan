import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Core, type CoreEvent } from '../src/main/core';
import { coreBinary } from '../src/main/serve';
import { startCore } from './config-fixture';

const capabilities = { embeddedBrowser: true, localFiles: true, externalBrowser: true, vnc: true };

test('the desktop backend exits silently on EOF before startup', () => {
  assert.equal(execFileSync(coreBinary, { input: '', encoding: 'utf8' }), '');
});

test('desktop snapshots are explicit and requests preserve events and field errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bartizan-ipc-'));
  const events: CoreEvent[] = [];
  const core = await Core.start(root, capabilities, event => events.push(event));
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }); });
  const snapshot = await core.snapshot();
  assert.equal(events.length, 0);
  assert.deepEqual(snapshot.find(event => event.type === 'state')?.state.capabilities, capabilities);
  assert.equal(snapshot.find(event => event.type === 'errors')?.initial, true);
  await core.request('attach');
  await core.request('reload-config');
  assert.deepEqual(events.find(event => event.type === 'state')?.state.capabilities, capabilities);
  const { token } = await core.request('profile-draft');
  await assert.rejects(core.request('validate-profile', [{ token, values: {}, reset: [] }]), error => {
    assert.ok(error instanceof Error && 'fields' in error);
    assert.deepEqual(error.fields, { host: 'Host is required' });
    return true;
  });
  await core.request('detach');
  await core.close();
  await assert.rejects(core.snapshot(), /Backend is closed/);
});

test('buffered state cannot reopen terminals after a transport error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bartizan-ipc-'));
  const events: string[] = [];
  const core = await Core.start(root, capabilities, event => events.push(event.type));
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }); });
  await core.request('attach');
  events.length = 0;
  const child = core['child'];
  child.stdout.prependOnceListener('readable', () => child.stdin.emit('error', new Error('Broken pipe')));
  await assert.rejects(core.request('reload-config'), /Broken pipe/);
  await core.close();
  assert.deepEqual(events, ['transport']);
});

test('desktop file requests preserve sliced bytes and distinguish empty reads from null', async t => {
  const { root, core } = await startCore(t);
  const file = (request: object) => core.request('file', [null, request]);
  const path = join(root, 'sample');
  const data = randomBytes(150000).subarray(13, -17);
  const writer = await file({ action: 'open', path, write: true });
  await file({ action: 'write', handle: writer, data });
  await file({ action: 'close', handle: writer, commit: true });
  assert.deepEqual(await readFile(path), data);
  const handle = await file({ action: 'open', path, write: false });
  const chunks = [];
  for (;;) {
    const [chunk, missing] = await Promise.all([file({ action: 'read', handle }), file({ action: 'stat', path: path + '.missing' })]);
    assert.equal(missing, null);
    assert.ok(chunk instanceof Uint8Array);
    if (!chunk.length) break;
    chunks.push(chunk);
  }
  assert.deepEqual(Buffer.concat(chunks), data);
  await file({ action: 'close', handle });
});
