import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/** Opens a new browser session for a connection and shows an address in its tab. */
export async function browse(app, connectionId, url) {
  const id = await app.api('newBrowser', connectionId);
  const tab = (await app.waitState(s => s.workspaces.find(w => w.id === id)?.tabs.length)).workspaces.find(w => w.id === id).tabs[0].id;
  await app.api('browser', id, 'navigate', tab, url);
  return id;
}

export async function testPageClose(app, connectionId, url) {
  const { application, state, api } = app;
  const id = await browse(app, connectionId, url);
  await expect.poll(async () => (await state()).workspaces.find(w => w.id === id)?.tabs[0]?.title).toBe('Remote fixture');
  await api('browser', id, 'new', undefined, `${url}&second=1`);
  await expect.poll(async () => (await state()).workspaces.find(w => w.id === id)?.tabs.every(t => !t.loading && t.title === 'Remote fixture')).toBe(true);
  await api('showBrowser', id, { x: 300, y: 160, width: 600, height: 400 });
  await application.evaluate(({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find(w => w.getURL() === url);
    if (!contents) throw new Error(JSON.stringify({ url, urls: webContents.getAllWebContents().map(w => w.getURL()) }));
    void contents.executeJavaScript('setTimeout(() => window.close(), 0)');
  }, url);
  await expect.poll(async () => (await state()).workspaces.find(w => w.id === id)?.tabs.length).toBe(1);
  const last = (await state()).workspaces.find(w => w.id === id).tabs[0].id;
  await api('browser', id, 'select', last);
  await application.evaluate(({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find(w => w.getURL() === `${url}&second=1`);
    contents.focus();
    if (!contents) throw new Error(JSON.stringify({ url, urls: webContents.getAllWebContents().map(w => w.getURL()) }));
    void contents.executeJavaScript('setTimeout(() => window.close(), 0)');
  }, url);
  await expect.poll(async () => (await state()).workspaces.find(w => w.id === id)?.tabs.length).toBe(0);
  assert.equal(await application.evaluate(({ webContents }, url) => webContents.getAllWebContents().some(w => w.getURL().startsWith(url)), url), false);
  await api('browser', id, 'close-workspace');
  await expect.poll(async () => (await state()).workspaces.some(w => w.id === id)).toBe(false);
  await api('showBrowser', null);
  console.log('Self-closing pages discard their tabs and leave their session open until it is closed.');
}

export async function testDisconnectCleanup(app, id, url) {
  const { application, state, api } = app;
  const page = code => application.evaluate(({ webContents }, { url, code }) => webContents.getAllWebContents().find(w => w.getURL() === url).executeJavaScript(code), { url, code });
  await page('document.body.dataset.kept = "yes"');
  await api('disconnect', id);
  const current = await state();
  assert.equal(current.connections.find(c => c.id === id).status, 'closed');
  assert.ok(current.workspaces.some(w => w.connectionId === id));
  await expect.poll(() => page('fetch(location.href).then(() => "loaded", () => "failed")')).toBe('failed');
  assert.equal(await page('document.body.dataset.kept'), 'yes');
  console.log('Disconnect keeps browser pages and their state while their requests fail.');
}

export async function testTransportDiagnostics(app, serverPid) {
  const { page, state, api, waitState } = app;
  const children = async pid => (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '')).trim().split(/\s+/).filter(Boolean);
  const before = new Set(await children(serverPid));
  const id = await api('connect', { profileId: 'other' });
  await expect.poll(async () => (await state()).connections.find(c => c.id === id)?.status).toBe('connected');
  const peers = (await children(serverPid)).filter(pid => !before.has(pid));
  assert.equal(peers.length, 1);
  const { id: terminal, attempt } = (await state()).terminals.find(t => t.connectionId === id);
  await page.evaluate(({ terminal, id }) => {
    window.rigDiagnostics = []; window.rigTerminal = '';
    window.rigDiagnosticsOff = window.bartizan.onEvent(event => {
      if (event.type === 'errors') window.rigDiagnostics = event.log.history.filter(entry => entry.source === 'ssh' && entry.connectionId === id).map(({ message, count }) => ({ message, count }));
      if (event.type === 'data' && event.id === terminal) window.rigTerminal += event.data;
    });
  }, { terminal, id });
  await api('input', terminal, "printf 'BEFORE_%s\\n' DROP\n");
  await expect.poll(() => page.evaluate(() => window.rigTerminal)).toContain('BEFORE_DROP');
  const { createServer } = await import('node:net');
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const workspace = await browse(app, id, `http://localhost:${port}/`);
  await expect.poll(async () => Boolean((await state()).workspaces.find(w => w.id === workspace)?.tabs[0]?.error)).toBe(true);
  for (let i = 0; i < 5; i++) {
    await api('browser', workspace, 'reload');
    await expect.poll(async () => Boolean((await state()).workspaces.find(w => w.id === workspace)?.tabs[0]?.error)).toBe(true);
  }
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => window.rigDiagnostics), []);
  assert.doesNotMatch(await page.evaluate(() => window.rigTerminal), /open failed/);
  const stopPeer = async pid => {
    for (const child of await children(pid)) await stopPeer(child);
    try { process.kill(Number(pid), 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  await stopPeer(peers[0]);
  const dropped = await waitState(s => s.connections.some(c => c.id === id && c.status === 'closed' && c.failure), 'failed SSH backend');
  const summary = dropped.connections.find(c => c.id === id).failure;
  assert.equal(dropped.terminals.find(t => t.id === terminal).failure, undefined);
  assert.ok(summary.length <= 128);
  const diagnostics = () => page.evaluate(() => window.rigDiagnostics);
  await expect.poll(async () => (await diagnostics()).length).toBe(1);
  const log = await diagnostics();
  assert.equal(log[0].count, 1);
  assert.ok(log[0].message.length <= 4096);
  assert.ok(log[0].message.split('\n').length <= 4);
  assert.match(log[0].message, /closed|reset|Broken pipe|fatal/i);
  const reconnects = await page.evaluate(id => Promise.all([window.bartizan.reconnect(id), window.bartizan.reconnect(id)]), id);
  assert.deepEqual(reconnects, [id, id]);
  const resumed = await waitState(s => s.terminals.some(t => t.id === terminal && t.status === 'connected' && t.attempt !== attempt), 'terminal to resume after transport loss');
  assert.equal(resumed.connections.find(c => c.id === id).failure, undefined);
  assert.deepEqual(resumed.terminals.filter(t => t.connectionId === id).map(t => t.id), [terminal]);
  await api('input', terminal, "printf 'AFTER_%s\\n' DROP\n");
  await expect.poll(() => page.evaluate(() => window.rigTerminal)).toMatch(/BEFORE_DROP[\s\S]*AFTER_DROP/);
  await api('disconnect', id);
  assert.deepEqual(await page.evaluate(() => { window.rigDiagnosticsOff(); return window.rigDiagnostics; }), log);
  await api('removeConnection', id);
  console.log('Browser request failures stay out of Errors. Transport loss logs once and retry restores the same terminal.');
}

export async function testAuthenticationTransportLoss(app) {
  const { application, state, api } = app;
  const main = await application.evaluate(() => process.pid);
  const children = async () => (await readFile(`/proc/${main}/task/${main}/children`, 'utf8')).trim().split(/\s+/);
  const before = new Set(await children());
  const id = await api('connect', { profileId: 'ask' });
  await expect.poll(async () => (await state()).challenges.some(c => c.connectionId === id)).toBe(true);
  let backend;
  for (const pid of (await children()).filter(pid => !before.has(pid))) {
    const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
    if (args[0].endsWith('/bartizan-core')) backend = Number(pid);
  }
  assert.ok(backend);
  process.kill(backend, 'SIGKILL');
  await expect.poll(async () => {
    const current = await state();
    return current.connections.find(c => c.id === id)?.status === 'closed' && !current.challenges.some(c => c.connectionId === id);
  }, { timeout: 2000 }).toBe(true);
  await api('removeConnection', id);
  console.log('A backend lost during authentication closes immediately and dismisses its challenge.');
}

export async function testBrowserStartupDisconnect(app, url) {
  const { application, api, waitState } = app;
  const main = await application.evaluate(() => process.pid);
  const children = async () => (await readFile(`/proc/${main}/task/${main}/children`, 'utf8')).trim().split(/\s+/);
  const before = new Set(await children());
  const id = await api('connect', { profileId: 'other' });
  await waitState(s => s.connections.find(c => c.id === id)?.status === 'connected');
  let backend;
  for (const pid of await children()) {
    if (before.has(pid)) continue;
    const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
    if (args[0].endsWith('/bartizan-core')) backend = Number(pid);
  }
  assert.ok(backend);
  await application.evaluate(({ session }) => {
    const original = session.fromPartition;
    session.fromPartition = (...args) => {
      const partition = original(...args);
      if (!args[0].startsWith('browser-')) return partition;
      session.fromPartition = original;
      const offline = partition.enableNetworkEmulation.bind(partition);
      partition.enableNetworkEmulation = options => { globalThis.rigBrowserOffline = options.offline; offline(options); };
      const setProxy = partition.setProxy.bind(partition);
      partition.setProxy = async options => {
        await setProxy(options);
        await new Promise(resolve => { globalThis.rigReleaseProxy = resolve; });
      };
      return partition;
    };
  });
  const opening = api('newBrowser', id);
  await expect.poll(() => application.evaluate(() => Boolean(globalThis.rigReleaseProxy))).toBe(true);
  process.kill(backend, 'SIGKILL');
  await waitState(s => s.connections.find(c => c.id === id)?.status === 'closed');
  await application.evaluate(() => { globalThis.rigReleaseProxy(); delete globalThis.rigReleaseProxy; });
  const workspace = await opening;
  assert.equal(await application.evaluate(() => globalThis.rigBrowserOffline), true);
  const snapshot = await waitState(s => s.workspaces.find(w => w.id === workspace)?.tabs.length);
  const tab = snapshot.workspaces.find(w => w.id === workspace).tabs[0].id;
  await api('browser', workspace, 'navigate', tab, url);
  await waitState(s => s.workspaces.find(w => w.id === workspace)?.tabs[0]?.error);
  await api('removeConnection', id);
  console.log('A browser created during SSH transport loss is offline before its first navigation.');
}
