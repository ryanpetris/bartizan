import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/client';
import type { FileSystem } from '../src/file-system';
import type { Connection, FileTransfer } from '../src/shared';
import type { Request } from '../src/transport';

test('desktop transfers send one selection and refresh the resolved destination on completion', async () => {
  const requests: Request[] = [];
  const bartizan = createClient({
    onEvent: () => () => {},
    async request(request) {
      requests.push(request);
      return { id: request.id };
    },
  });
  Object.assign(globalThis, { window: { bartizan }, document: {}, addEventListener() {} });
  const { store } = await import('../src/renderer/store');
  const { onRefresh, queue, receiveTransfer, transferIndicator } = await import('../src/renderer/transfers');
  const connection = { id: 'connection', fileSession: 'session' } as Connection;
  store.state.capabilities.localFiles = true;
  store.state.connections.push(connection);
  const endpoint = (connectionId: string | null): FileSystem => ({
    connectionId, label: '', async run() { assert.fail('Desktop file data must stay in Core'); },
  });
  const entries = [{ name: 'input', kind: 'directory' }, { name: 'file', kind: 'file', size: 3 }] as const;
  queue(connection.id, { fs: endpoint(null), path: '/source', entries: [...entries] },
    { fs: endpoint(connection.id), path: '/target', entries: [] });
  assert.deepEqual(requests, [{ id: 1, method: 'transfer-queue', args: [connection.id, {
    session: 'session', source: '/source', target: '/target', entries, upload: true, viaLink: undefined,
  }] }]);

  const item: FileTransfer = {
    id: 'transfer', entry: entries[0], path: '/source/input', to: '/target/input (2)', upload: true,
    bytes: 0, started: Date.now(), status: 'Transferring',
  };
  const updates: unknown[] = [];
  const stop = onRefresh((fs, directory, subtree) => updates.push([fs.connectionId, directory, subtree]));
  const update = { type: 'transfer-update', connectionId: connection.id, completedBytes: 0 } as const;
  receiveTransfer({ ...update, items: [item] });
  receiveTransfer({ type: 'transfer-progress', connectionId: connection.id, id: item.id, bytes: 3 });
  assert.equal(transferIndicator(connection).count, 1);
  assert.deepEqual(updates, []);
  receiveTransfer({ ...update, items: [{ ...item, status: 'Completed', bytes: 3, finished: Date.now() }] });
  assert.equal(transferIndicator(connection).count, 0);
  assert.deepEqual(updates, [[connection.id, '/target', '/target/input (2)']]);
  stop();
});
