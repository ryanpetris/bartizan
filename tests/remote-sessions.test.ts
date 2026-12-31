import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client';
import type { Request } from '../src/transport';

test('refresh requests identify only the connection', async () => {
  const sent: Request[] = [];
  const client = createClient({
    request: async request => { sent.push(request); return { id: request.id }; },
    onEvent: () => () => {},
  });
  await client.refreshRemoteSessions('connection');
  assert.deepEqual(sent, [{ id: 1, method: 'refresh-remote-sessions', args: ['connection'] }]);
});
