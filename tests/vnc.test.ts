import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from '../src/client';
import { startCore, state } from './config-fixture';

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

test('the web backend rejects VNC requests including binary reads and writes', async t => {
  const { core } = await startCore(t, false);
  assert.equal((await state(core)).capabilities.vnc, false);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const method of ['new-vnc', 'reconnect-vnc', 'close-vnc', 'stop-vnc', 'read-vnc']) {
    await assert.rejects(core.request(method, ids), /desktop/);
  }
  await assert.rejects(core.request('write-vnc', ids, Uint8Array.of(1)), /desktop/);
});
