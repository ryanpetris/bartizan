import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BrowserWindow } from 'electron';
import { ApplicationSession } from '../src/main/application-session';
import { Browsers } from '../src/main/browser';
import type { BrowserSession } from '../src/main/browser-session';
import { BrowserWindowController } from '../src/main/browser-window';
import type { ApplicationId, Connection } from '../src/shared';

function launch(application: ApplicationId, action: BrowserSession['action']) {
  const sent: unknown[][] = [];
  const connection = new Browsers({ id: 'connection', status: 'connected' } as Connection,
    async (...args) => { sent.push(args); }, () => {}, new BrowserWindowController(), {} as BrowserWindow, () => {}, () => {});
  const browser = {
    info: { application: ApplicationSession.initial(application), tabs: [{ id: 'tab', saved: { id: 'editor' } }] },
    tabs: new Map([['tab', {}]]), action, sync() {},
  } as unknown as BrowserSession;
  connection.entries.set('workspace', browser);
  const session = browser.application = new ApplicationSession(connection, browser, application);
  session.start();
  return { connection, browser, session, sent };
}

test('a closing application keeps its launch until remote cleanup even if navigation fails', async () => {
  let rejectNavigation!: (error: Error) => void;
  const navigation = new Promise<void>((_resolve, reject) => { rejectNavigation = reject; });
  const { connection, browser, session, sent } = launch('vscode', () => navigation);
  const launchId = session.id;
  assert.match(launchId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(sent, [['browser-tabs', 1, true], ['application-start', launchId, 'vscode']]);
  connection.receive({ type: 'applications.ready', launchId, view: { kind: 'browser', url: 'http://localhost/' } });
  browser.closed = true;
  session.close();
  connection.receive({ type: 'applications.progress', launchId, phase: 'downloading' });
  rejectNavigation(new Error('Browser tab is closed'));
  await Promise.resolve();
  assert.equal(connection.applications.get(launchId), session);
  assert.deepEqual(sent.at(-1), ['application-stop', launchId]);
  connection.receive({ type: 'applications.ended', launchId, reason: 'stopped' });
  assert.equal(connection.applications.size, 0);
});

test('saved applications reuse a running tab and retry a failed launch with new consent', async () => {
  const { connection, browser, session, sent } = launch('vscode', async () => {});
  const original = session.id;
  const tab = { type: 'application', builtin: 'vscode' } as const;
  await connection.openSaved('editor', tab);
  assert.equal(session.id, original);
  connection.receive({ type: 'helper.error', message: 'Helper stopped' });
  await connection.openSaved('editor', tab);
  const launchId = session.id;
  assert.notEqual(launchId, original);
  assert.deepEqual(sent.slice(-2), [['application-stop', original], ['application-start', launchId, 'vscode']]);
  connection.receive({ type: 'applications.consent', launchId, consentId: 'consent', content: { text: 'Confirm' } });
  await assert.rejects(session.respond('expired', true), /expired/);
  await session.respond('consent', true);
  assert.deepEqual(sent.at(-1), ['application-respond', launchId, 'consent', true]);
  assert.equal(browser.info.application?.event?.type, 'applications.progress');
  connection.sync({ ...connection.info, status: 'closed' });
  connection.sync({ ...connection.info, status: 'connected' }, 1234);
  assert.notEqual(session.id, launchId);
  assert.deepEqual(sent.at(-1), ['application-start', session.id, 'vscode']);
});

test('declining consent prevents automatic launch on reconnect', async () => {
  const { connection, session, sent } = launch('vscode', async () => {});
  const launchId = session.id;
  connection.receive({ type: 'applications.consent', launchId, consentId: 'consent', content: { text: 'Confirm' } });
  await session.respond('consent', false);
  connection.sync({ ...connection.info, status: 'closed' });
  connection.sync({ ...connection.info, status: 'connected' }, 1234);
  assert.equal(session.id, launchId);
  assert.deepEqual(sent.at(-1), ['application-respond', launchId, 'consent', false]);
});
