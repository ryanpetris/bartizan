import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BrowserWindow } from 'electron';
import { ApplicationSession, type ApplicationUpdate } from '../src/main/application-session';
import { Browsers } from '../src/main/browser';
import type { BrowserSession } from '../src/main/browser-session';
import { BrowserWindowController } from '../src/main/browser-window';
import type { Connection } from '../src/shared';

const ready: ApplicationUpdate = {
  type: 'application', workspaceId: 'workspace', connectionId: 'connection', action: 'navigate',
  state: {
    application: 't3',
    event: { type: 'applications.ready', launchId: 'launch', view: { kind: 'browser', url: 'http://localhost/login#token' } },
  },
};

function launch(action: BrowserSession['action'], getURL = () => '') {
  const sent: unknown[][] = [];
  const connection = new Browsers({ id: 'connection', status: 'connected' } as Connection,
    async (...args) => { sent.push(args); }, () => {}, new BrowserWindowController(), {} as BrowserWindow, () => {}, () => {});
  const browser = {
    owner: connection, info: { id: 'workspace', tabs: [{ id: 'tab', saved: { id: 'editor' }, loading: false }] },
    tabs: new Map([['tab', { view: { webContents: { getURL, isDestroyed: () => false } } }]]), action, sync() {},
  } as unknown as BrowserSession;
  connection.entries.set('workspace', browser);
  const session = browser.application = new ApplicationSession(browser);
  session.receive(ready);
  return { connection, browser, session, sent };
}

test('the browser reports committed URLs separately from pending navigation', () => {
  let committed = '';
  const actions: unknown[][] = [];
  const { browser, session, sent } = launch(async (...args) => { actions.push(args); }, () => committed);
  const tab = browser.info.tabs[0];
  tab.loading = true; tab.url = 'http://localhost/login#token';
  session.browserChanged();
  committed = 'http://localhost/login?query';
  session.browserChanged();
  tab.loading = false; tab.url = committed = 'http://localhost/';
  session.browserChanged();
  session.browserChanged();
  committed = 'http://localhost:8080/';
  session.browserChanged();
  assert.deepEqual(sent.slice(1).map(call => call[3]), [
    { type: 'page', loading: true, loaded: true, committed: '' },
    { type: 'page', loading: true, loaded: true, committed: 'http://localhost/login?query' },
    { type: 'page', loading: false, loaded: true, committed: 'http://localhost/' },
    { type: 'page', loading: false, loaded: true, committed: 'http://localhost:8080/' },
  ]);
  session.receive({ ...ready, state: { ...ready.state, page: 'open' }, action: null });
  session.receive({ ...ready, action: 'reload' });
  assert.deepEqual(actions, [['navigate', 'tab', 'http://localhost/login#token'], ['reload', 'tab', undefined, true]]);
});

test('failed navigation identifies its launch and closing suppresses late failures', async () => {
  let reject!: (error: Error) => void;
  const navigation = new Promise<void>((_resolve, rejectNavigation) => { reject = rejectNavigation; });
  const { browser, session, sent } = launch(() => navigation);
  browser.closed = true;
  session.close();
  reject(new Error('Browser tab is closed'));
  await Promise.resolve();
  assert.deepEqual(sent.at(-1), ['application-stop', 'workspace']);
  const failed = launch(async () => { throw new Error('Navigation error'); });
  await Promise.resolve();
  assert.deepEqual(failed.sent.at(-1), ['application-navigation', 'workspace', 'launch', { type: 'failed' }]);
});

test('saved tabs report errors without changing the tab count and follow Core recovery commands', async () => {
  const actions: unknown[][] = [];
  const { connection, browser, sent } = launch(async (...args) => { actions.push(args); });
  const tab = browser.info.tabs[0];
  tab.error = 'Page crashed';
  connection.changed();
  connection.changed();
  const page = { workspaceId: 'workspace', tabId: 'tab' };
  assert.deepEqual(sent, [
    ['browser-tabs', 1, { editor: { ...page, failed: false } }, undefined],
    ['browser-tabs', 1, { editor: { ...page, failed: true } }, undefined],
  ]);
  await connection.openSaved({ type: 'open-saved', connectionId: 'connection', action: 'navigate', ...page, url: 'https://example.invalid/' });
  assert.deepEqual(actions.at(-1), ['navigate', 'tab', 'https://example.invalid/', true]);
});

test('losing Core ends pending consent and preserves an existing failure', () => {
  const { session, browser } = launch(async () => {});
  session.receive({ ...ready, action: null, state: {
    application: 't3', event: { type: 'applications.consent', launchId: 'launch', consentId: 'terms', content: { text: 'Terms' } },
  } });
  session.coreClosed();
  const ended = browser.info.application?.event;
  assert.equal(ended?.type, 'applications.ended');
  assert.equal(ended.reason, 'failed');
  session.coreClosed();
  assert.equal(browser.info.application?.event, ended);
});
