import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { createBackend } from '../src/backend/app';
import { Core } from '../src/main/core';
import { Browsers } from '../src/main/browser';
import { BrowserWindowController } from '../src/main/browser-window';
import type { Event, State } from '../src/shared';
import { dispatch } from '../src/transport';

test('the desktop bridge keeps browser operations private and merges local state on reload', async t => {
  const id = 'connection';
  const state = {
    settings: { ui: { theme: 'tabs', color_mode: 'dark' } }, vncs: [], challenges: [{ id: 'ssh' }],
    connections: [{ id, status: 'connected', proxyPort: 1234 }],
  } as unknown as State;
  const events: Event[] = [];
  const calls: unknown[][] = [];
  let emit!: Parameters<typeof Core.start>[2];
  t.mock.method(Core, 'start', async (...args: Parameters<typeof Core.start>) => {
    emit = args[2];
    return {
      snapshot: async () => [{ type: 'state', state }],
      async request(method: string, args: unknown[]) {
        calls.push([method, args]);
        if (method === 'attach') {
          emit({ type: 'state', state });
          emit({ type: 'transfer-update', connectionId: id, items: [], completedBytes: 1 });
        }
        if (method === 'profile-save') throw Object.assign(new Error('Enter a host'), { fields: { host: 'Enter a host' } });
      },
      async close() {},
    };
  });
  let browser!: Browsers;
  const backend = await createBackend({
    config: '', capabilities: { embeddedBrowser: true, localFiles: true, externalBrowser: true, vnc: true },
    send: event => events.push(event),
    extend: () => ({
      create(info, request, changed) {
        browser = new Browsers(info, request, changed, new BrowserWindowController(), {} as BrowserWindow, () => {}, () => {});
        return browser;
      },
      state: () => ({ workspaces: [], challenges: [{ id: 'browser', workspaceId: 'workspace', tabId: 'tab', origin: '', realm: '', scheme: 'basic' }] }),
      answer: id => id === 'browser', close() {}, replay() {},
    }),
  });
  t.after(() => backend.close());
  for (const method of ['attach', 'detach', 'snapshot', 'browser-tabs', 'enable-integration', 'application-start',
    'application-stop', 'application-respond', 'application-retry', 'application-navigation', 'read-vnc', 'write-vnc', 'transfer-publish']) {
    await assert.rejects(backend.request(method, []), /Unsupported operation/);
  }
  await backend.request('answer', ['browser', null]);
  assert.deepEqual(calls, []);
  await backend.request('answer', ['ssh', null]);
  assert.deepEqual(calls, [['answer', ['ssh', null]]]);
  const response = await dispatch({ id: 1, method: 'profile-save', args: [] }, backend.request);
  assert.deepEqual(response.fields, { host: 'Enter a host' });
  browser.downloads = [];
  await backend.attach();
  assert.deepEqual(events.map(event => event.type), ['state', 'transfer-update']);
  const loaded = events.find(event => event.type === 'state')!.state;
  assert.deepEqual(loaded.challenges.map(entry => entry.id), ['ssh', 'browser']);
  assert.deepEqual(loaded.connections, [{ id, status: 'connected', downloads: [] }]);
  assert.equal(browser.port, 1234);
  const open = t.mock.method(browser, 'open', async () => 'workspace');
  emit({ type: 'publish-progress', id: 'download', bytes: 10 });
  emit({ type: 'open-saved', connectionId: id, action: 'open', saved: { id: 'wiki', name: 'wiki' }, url: 'https://example.invalid/' });
  emit({ type: 'transfer-progress', connectionId: id, id: 'file', bytes: 50 });
  await Promise.resolve();
  assert.deepEqual(open.mock.calls[0].arguments.at(-1), { id: 'wiki', name: 'wiki' });
  assert.deepEqual(events.map(event => event.type), ['state', 'transfer-update', 'transfer-progress']);
  emit({ type: 'state', state: { ...state, connections: [{ ...loaded.connections[0], status: 'closed' }] } });
  assert.equal(browser.port, undefined);
  assert.deepEqual(backend.state().connections[0].downloads, []);
});
