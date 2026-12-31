import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client';
import type { Event } from '../src/shared';
import type { Request } from '../src/transport';

test('subscribers independently receive messages and unsubscribe without consuming them', async t => {
  const listeners = new Set<(event: Event) => void>();
  const sent: Request[] = [];
  const client = createClient({
    request: async request => { sent.push(request); return { id: request.id }; },
    onEvent(callback) { listeners.add(callback); return () => listeners.delete(callback); },
  });
  const failed = t.mock.method(console, 'error', () => {});
  client.onHelperMessage('sessions.snapshot', ({ message }) => {
    message.sessions.length = 0;
    throw new Error('subscriber failed');
  });
  const received: number[] = [];
  const off = client.onHelperMessage('sessions.snapshot', ({ message }) => received.push(message.sessions.length));
  const event: Event = {
    type: 'helper', connectionId: 'connection',
    message: {
      type: 'sessions.snapshot', sources: ['one'], errors: [],
      sessions: [{ source: 'one', key: 'a', label: 'build', group: 'tmux', detail: '2 windows', attached: false, commands: {} }],
    },
  };
  for (const listener of listeners) listener(event);
  assert.deepEqual(received, [1]);
  assert.equal(failed.mock.callCount(), 1);
  off();
  for (const listener of listeners) listener(event);
  assert.deepEqual(received, [1]);
  await client.sendHelperMessage('connection', { type: 'sessions.refresh' });
  assert.deepEqual(sent, [{ id: 1, method: 'helper-message', args: ['connection', { type: 'sessions.refresh' }] }]);
});
