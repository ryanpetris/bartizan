import electron from 'electron';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { require } from 'tsx/cjs/api';

const { app, BrowserWindow } = electron;

if (typeof electron === 'string') {
  const { withDirectory } = await import('./lib/harness.mjs');
  await withDirectory('downloads', async directory => {
    const home = name => { mkdirSync(join(directory, name)); return join(directory, name); };
    const child = spawn(electron, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, BARTIZAN_DOWNLOADS_RIG: directory, XDG_CONFIG_HOME: home('config'), XDG_CACHE_HOME: home('cache'), XDG_DATA_HOME: home('data'), LC_ALL: 'C' },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    child.stdout.destroy(); child.stderr.destroy();
    process.stdout.write(stdout);
    if (code !== 0) throw new Error(`Download rig failed with ${code}\n${stderr}`);
  });
} else {
  const directory = process.env.BARTIZAN_DOWNLOADS_RIG;
  app.setPath('userData', join(directory, 'state'));
  app.setPath('downloads', join(directory, 'downloads'));
  app.enableSandbox();
  app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}

async function run() {
  const { Browsers } = require('../../src/main/browser.ts', import.meta.url);
  const { BrowserWindowController } = require('../../src/main/browser-window.ts', import.meta.url);
  const { Core } = require('../../src/main/core.ts', import.meta.url);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (predicate, message) => {
    for (const deadline = Date.now() + 20000; !predicate(); await sleep(50)) if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
  };
  const pending = () => [...browsers.entries.values()].find(entry => entry.hasDownloadDialog());
  const answer = async save => {
    const entry = pending();
    const info = browsers.downloads.find(item => item.workspaceId === entry.info.id && item.state === 'progressing' && !item.destination);
    entry.download(save ? 'save' : 'cancel', info.id, save ? { remote: false, path: join(downloads, info.name), replace: false } : undefined);
    await until(() => !pending(), 'the picker to close');
  };

  const server = createServer((request, response) => {
    if (request.url.startsWith('/slow')) {
      response.setHeader('Content-Disposition', `attachment; filename="ongoing-${request.url.slice(-1)}.bin"`);
      response.setHeader('Content-Length', 64 * 1024 * 1024);
      const timer = setInterval(() => response.write(Buffer.alloc(32768)), 20);
      response.once('close', () => clearInterval(timer));
    } else if (request.url.startsWith('/download')) {
      response.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"');
      response.end('fixture');
    } else response.end('<title>Fixture</title><body>Downloads</body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const downloads = app.getPath('downloads');
  mkdirSync(downloads);
  const downloadsClean = () => !readdirSync(downloads).length &&
    !readdirSync(app.getPath('userData')).some(name => name.startsWith('download-'));
  const window = new BrowserWindow({ width: 900, height: 700, webPreferences: { sandbox: true } });
  await window.loadURL('data:text/html,Host');
  const host = new BrowserWindowController();
  const connection = { id: 'fixture', profileId: 'fixture', status: 'connected' };
  const core = await Core.start(app.getPath('userData'), { embeddedBrowser: true, localFiles: true, externalBrowser: false, vnc: true }, event => {
    if (event.type === 'publish-progress') browsers.progress(event.id, event.bytes);
  });
  const request = async (method, ...args) => {
    if (method === 'enable-integration' || method === 'browser-tabs') return;
    return core.request(method, [connection.id, ...args]);
  };
  const create = () => {
    const owner = new Browsers(connection, request, () => {}, host, window, () => {}, () => {});
    owner.sync(connection, 1);
    return owner;
  };
  let browsers = create();

  const counts = { accepted: 0, rejected: 0, cancelled: 0, completed: 0 };
  const total = () => counts.accepted + counts.rejected;
  const observe = (event, item) => {
    if (event.defaultPrevented) { counts.rejected++; return; }
    counts.accepted++;
    counts.last = item;
    item.once('done', (_event, state) => { if (state === 'cancelled') counts.cancelled++; if (state === 'completed') counts.completed++; });
  };
  /** Opens a tab on the fixture page, in a new browser session unless one is given, and shows it. */
  const tab = async session => {
    const id = await browsers.open(undefined, session ?? 'new');
    const entry = browsers.entries.get(id);
    if (!session) {
      await entry.session.setProxy({ mode: 'direct' });
      entry.session.on('will-download', observe);
    }
    const [tabId, controller] = [...entry.tabs].at(-1);
    const view = controller.view;
    await view.webContents.loadURL(`${origin}/`);
    host.show(id, { x: 0, y: 0, width: 900, height: 700 });
    return { id, entry, tabId, view };
  };
  const inPage = (view, script) => view.webContents.executeJavaScript(script);
  const burst = view => inPage(view, 'for (let i = 0; i < 10; i++) { const frame = document.createElement("iframe"); frame.src = "/download?" + i; document.body.append(frame); }');
  const closeItself = view => inPage(view, 'setTimeout(() => window.close(), 0)');

  const a = await tab();
  await burst(a.view);
  await until(() => total() === 10 && pending(), 'the first burst');
  assert.equal(counts.accepted, 1);
  const b = await tab(a.id);
  await burst(b.view);
  await until(() => total() === 20, 'the second tab burst');
  assert.equal(counts.accepted, 1);
  assert.ok(pending());
  await assert.rejects(a.entry.close(), /Close the download dialog first/);
  await assert.rejects(host.action(a.id, 'close', b.tabId), /Close the download dialog first/);
  assert.equal(a.entry.tabs.size, 2);
  console.log('A browser session shows one save dialog at a time and keeps its tabs while it is open.');

  await answer(false);
  await until(() => browsers.downloads[0].state === 'cancelled', 'the cancelled download');
  await burst(a.view);
  await until(() => total() === 30, 'the burst after cancelling');
  assert.equal(counts.accepted, 1);
  assert.equal(pending(), undefined);
  await burst(b.view);
  await until(() => total() === 40 && pending(), 'the other tab dialog');
  assert.equal(counts.accepted, 2);
  await answer(false);
  await host.action(a.id, 'select', a.tabId);
  for (const type of ['mouseDown', 'mouseUp']) a.view.webContents.sendInputEvent({ type, button: 'left', x: 30, y: 30, clickCount: 1 });
  await burst(a.view);
  await until(() => total() === 50 && pending(), 'the dialog after a click');
  assert.equal(counts.accepted, 3);
  await answer(false);
  await until(() => browsers.downloads.filter(item => item.state === 'cancelled').length === 3, 'the cancelled downloads');
  a.entry.session.off('will-download', observe);
  await a.entry.close();
  const late = new Promise(resolve => a.entry.session.once('will-download', event => resolve(event.defaultPrevented)));
  a.entry.session.downloadURL(`${origin}/download?closed`);
  assert.equal(await late, true);
  assert.equal(pending(), undefined);
  console.log('Cancelling a save dialog quiets only its tab until the user clicks in it, and a closed session refuses downloads.');

  const d = await tab();
  await burst(d.view);
  await until(() => counts.accepted === 4 && pending(), 'the dialog before the page closes');
  await closeItself(d.view);
  await until(() => d.entry.tabs.size === 0, 'the page to close');
  assert.deepEqual(d.entry.info.tabs, []);
  await answer(true);
  await until(() => browsers.downloads[0].state === 'completed', 'the saved download');
  assert.ok(browsers.entries.has(d.id));
  assert.equal(browsers.downloads[0].received, Buffer.byteLength('fixture'));
  const saved = join(downloads, 'fixture.txt');
  assert.equal(readFileSync(saved, 'utf8'), 'fixture');
  rmSync(saved);
  await d.entry.close();
  console.log('A page that closes itself leaves its download to be saved and its session open.');

  const c = await tab();
  await burst(c.view);
  await until(() => counts.accepted === 5 && pending(), 'the dialog before disconnecting');
  await browsers.closeConnection();
  assert.equal(browsers.entries.size, 0);
  assert.equal(pending(), undefined);
  await until(downloadsClean, 'the pending save to remove its files');
  console.log('Removing the connection closes its sessions, and cancels a pending save.');

  browsers = create();
  const unrelated = await tab();
  const e = await tab();
  await inPage(e.view, 'const frame = document.createElement("iframe"); frame.src = "/slow1"; document.body.append(frame)');
  await until(() => pending(), 'the dialog for the transfer');
  await closeItself(e.view);
  await until(() => e.entry.tabs.size === 0, 'the page to close');
  await answer(true);
  await until(() => counts.last.getReceivedBytes() > 0, 'the transfer to run');
  assert.equal(counts.last.getState(), 'progressing');
  let cancelled = counts.cancelled;
  assert.ok(browsers.entries.has(e.id));
  await e.entry.close();
  await until(() => counts.last.getState() === 'cancelled', 'the transfer to stop');
  assert.equal(counts.cancelled, cancelled + 1);
  assert.equal(unrelated.entry.tabs.size, 1);
  await unrelated.entry.close();
  console.log('A saved transfer continues after its page closes, and closing its session cancels it.');

  const f = await tab();
  await inPage(f.view, 'const frame = document.createElement("iframe"); frame.src = "/slow2"; document.body.append(frame)');
  await until(() => pending(), 'the dialog before disconnecting');
  await answer(true);
  await until(() => counts.last.getReceivedBytes() > 0, 'the transfer before disconnecting');
  assert.equal(counts.last.getState(), 'progressing');
  cancelled = counts.cancelled;
  browsers.sync({ ...connection, status: 'closed' });
  await until(() => counts.last.getState() === 'cancelled', 'the transfer to stop on disconnect');
  assert.equal(counts.cancelled, cancelled + 1);
  assert.ok(browsers.entries.has(f.id));
  await f.entry.close();
  await until(downloadsClean, 'the cancelled transfers to remove their files');
  console.log('Disconnecting cancels running downloads and keeps the session.');
  await core.close();
  server.close();
}
