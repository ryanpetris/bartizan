import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/client';
import type { FileSystem } from '../src/file-system';
import type { Connection, FileTransfer } from '../src/shared';
import type { Request } from '../src/transport';

const requests: Request[] = [];
const bartizan = createClient({
  onEvent: () => () => {},
  async request(request) {
    requests.push(request);
    return { id: request.id };
  },
});
Object.assign(globalThis, { window: { bartizan }, document: { addEventListener() {} }, addEventListener() {} });

const summary = { bytes: 0, total: 0, up: 0, down: 0 };

test('desktop transfers send one selection and refresh the resolved destination on completion', async () => {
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
    bytes: 0, rate: 0, canRetry: false, status: 'Uploading',
  };
  const updates: unknown[] = [];
  const stop = onRefresh((fs, directory, subtree) => updates.push([fs.connectionId, directory, subtree]));
  const update = { type: 'transfer-update', connectionId: connection.id, summary } as const;
  receiveTransfer({ ...update, items: [item] });
  receiveTransfer({ type: 'transfer-progress', connectionId: connection.id, id: item.id, bytes: 3, rate: 0, summary });
  assert.equal(transferIndicator(connection).count, 1);
  assert.deepEqual(updates, []);
  receiveTransfer({ ...update, refresh: { connectionId: connection.id, directory: '/target', subtree: item.to },
    items: [{ ...item, status: 'Completed', bytes: 3, finished: Date.now() }] });
  assert.equal(transferIndicator(connection).count, 0);
  assert.deepEqual(updates, [[connection.id, '/target', '/target/input (2)']]);
  stop();
});

test('a download keeps one row through the picker, progress, publication, and replay', async () => {
  const { store } = await import('../src/renderer/store');
  const { onRefresh, pendingDownload, receiveTransfer, transferIndicator, transferring } = await import('../src/renderer/transfers');
  const connection = { id: 'downloads', status: 'connected' } as Connection;
  store.state.connections.push(connection);
  const update = { type: 'transfer-update', connectionId: connection.id, summary } as const;
  const item: FileTransfer = {
    id: 'download', workspaceId: 'workspace', path: 'Browser', entry: { name: 'input', kind: 'file', size: 8 },
    to: '', upload: false, status: 'Choosing', bytes: 0, rate: 0, canRetry: false,
  };
  const updates: unknown[] = [];
  const stop = onRefresh((fs, directory) => updates.push([fs.connectionId, directory]));
  receiveTransfer({ ...update, items: [item] });
  receiveTransfer({ ...update, items: [item] });
  assert.equal(pendingDownload(connection.id)?.id, item.id);
  assert.equal(transferIndicator(connection).count, 1);
  const saved = { ...item, upload: true, to: '/remote/input' };
  receiveTransfer({ ...update, items: [{ ...saved, status: 'Downloading' }] });
  assert.equal(pendingDownload(connection.id), undefined);
  receiveTransfer({ type: 'transfer-progress', connectionId: connection.id, id: item.id, bytes: 8, rate: 0, summary });
  receiveTransfer({ ...update, items: [{ ...saved, status: 'Uploading' }] });
  receiveTransfer({ type: 'transfer-progress', connectionId: connection.id, id: item.id, bytes: 4, rate: 0, summary });
  assert.equal(transferIndicator(connection).count, 1);
  assert.equal(transferring(connection.id), true);
  assert.deepEqual(updates, []);
  const completed = { ...saved, status: 'Completed' as const, bytes: 8, finished: Date.now() };
  receiveTransfer({ ...update, items: [completed], refresh: { connectionId: connection.id, directory: '/remote' } });
  receiveTransfer({ ...update, items: [completed] });
  assert.equal(transferring(connection.id), false);
  assert.deepEqual(updates, [[connection.id, '/remote']]);
  receiveTransfer({ ...update, items: [{ ...item, id: 'other', status: 'Failed', finished: Date.now() }] });
  assert.equal(transferIndicator(connection).error, true);
  receiveTransfer({ type: 'transfer-clear', connectionId: connection.id });
  assert.equal(transferIndicator(connection).error, false);
  stop();
});

test('a lost Core closes pending save dialogs and ends active desktop transfers', async () => {
  const { endTransfers, pendingDownload, receiveTransfer, transferring } = await import('../src/renderer/transfers');
  const connectionId = 'disconnected';
  const item: FileTransfer = {
    id: 'staged', workspaceId: 'tab', path: 'Browser', entry: { name: 'page', kind: 'file' },
    to: '', upload: false, status: 'Choosing', bytes: 0, rate: 0, canRetry: false,
  };
  receiveTransfer({ type: 'transfer-update', connectionId, summary,
    items: [item, { ...item, id: 'copy', workspaceId: undefined, status: 'Downloading' }] });
  assert.ok(pendingDownload(connectionId));
  endTransfers(connectionId, false);
  assert.equal(pendingDownload(connectionId), undefined);
  assert.equal(transferring(connectionId), false);
});
