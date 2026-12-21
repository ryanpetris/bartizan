import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { freePort, launch, sshProfile, startSshd, waitFor, withDirectory } from './lib/harness.mjs';
import { openSettings, closeSettings } from './lib/settings.mjs';

const row = (page, kind, id) => page.locator(`[data-kind="${kind}"][data-id="${id}"]`);
const terminalInput = page => page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea');
const select = (page, kind, id) => expect(row(page, kind, id)).toHaveAttribute('aria-current', 'page');
const press = (page, keys) => page.keyboard.press(keys);

await withDirectory('keyboard', async (directory, cleanup) => {
  const sshd = await startSshd(directory, { config: 'ForceCommand /bin/sh\n' });
  cleanup(sshd.stop);
  const config = join(directory, 'config.yaml');
  await writeFile(config, `version: 1\nsettings:\n  remoteSessionIntegration: false\nprofiles:\n  fixture:\n${sshProfile(sshd)}`);
  const vncPort = await freePort();
  const desktop = spawn('Xtigervnc', ['-displayfd', '1', '-rfbport', String(vncPort), '-localhost', '-SecurityTypes', 'None', '-geometry', '320x200'], { stdio: ['ignore', 'pipe', 'ignore'] });
  cleanup(() => desktop.kill());
  const vncReady = new Promise((resolve, reject) => {
    desktop.stdout.once('data', resolve);
    desktop.once('exit', code => reject(new Error(`VNC fixture exited with status ${code}`)));
    desktop.once('error', reject);
  });
  await vncReady;
  const http = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(`<title>Fixture ${request.url}</title><input autofocus>`);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup(() => { http.closeAllConnections(); http.close(); });
  const origin = `http://127.0.0.1:${http.address().port}`;

  const wm = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' });
  cleanup(() => wm.kill());
  await waitFor(() => execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' }).includes('window id #'), 'the window manager');
  const app = await launch(directory, config);
  cleanup(app.close);
  const { page, application, api, waitState } = app;
  const connection = await api('connect', { profileId: 'fixture' });
  const first = (await waitState(s => s.terminals.some(t => t.status === 'connected'))).terminals[0].id;
  await app.chooseConnection(connection);
  await select(page, 'terminal', first);
  const vnc = await api('newVnc', connection, { host: '127.0.0.1', port: vncPort });
  await expect(row(page, 'vnc', vnc)).toBeVisible();
  const workspace = await api('newBrowser', connection);
  const browser = s => s.workspaces.find(w => w.id === workspace);
  const a = browser(await waitState(s => browser(s)?.tabs.length === 1)).tabs[0].id;
  await api('browser', workspace, 'navigate', a, `${origin}/a`);
  await api('browser', workspace, 'new', undefined, `${origin}/b`);
  const b = browser(await waitState(s => browser(s)?.tabs.some(t => t.title === 'Fixture /b'))).tabs.find(t => t.url.endsWith('/b')).id;
  await row(page, 'tab', b).click({ button: 'right' });
  await app.menu.choose('Move Up');
  assert.deepEqual(await page.locator('[data-kind="tab"]').evaluateAll(items => items.map(item => item.dataset.id)), [b, a]);

  await row(page, 'terminal', first).click();
  await expect(terminalInput(page)).toBeFocused();
  await press(page, 'Control+Shift+t');
  const second = (await waitState(s => s.terminals.some(t => t.id !== first && t.status === 'connected'))).terminals.find(t => t.id !== first).id;
  await select(page, 'terminal', second);
  await expect(terminalInput(page)).toBeFocused();
  await row(page, 'terminal', first).focus();
  await press(page, 'ArrowDown');
  await expect(row(page, 'vnc', vnc)).toBeFocused();
  await expect(row(page, 'vnc', vnc)).toHaveCSS('outline-style', 'solid');
  const nativeKey = (keyCode, modifiers) => application.evaluate(({ webContents }, { keyCode, modifiers }) => {
    const contents = webContents.getFocusedWebContents();
    if (!contents?.getTitle().startsWith('Fixture /')) throw new Error('The keyboard is not in an embedded page');
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }, { keyCode, modifiers });
  const pageFocused = path => expect.poll(() => application.evaluate(({ webContents }) =>
    webContents.getFocusedWebContents()?.getURL())).toBe(origin + path);

  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await row(page, 'terminal', second).click();
    await press(page, 'Control+Tab');
    await select(page, 'terminal', first);
    await press(page, 'Control+PageDown');
    await select(page, 'vnc', vnc);
    await expect(page.locator('.vnc-surface:not([hidden]) canvas')).toBeFocused();
    await press(page, 'Tab');
    await expect(page.locator('html')).not.toHaveAttribute('data-focus-outlines');
    const viewOnly = page.getByRole('button', { name: 'View Only' });
    await viewOnly.click();
    await page.locator('.vnc-surface:not([hidden]) canvas').click();
    await press(page, 'Shift+Tab');
    await expect(page.locator('.vnc-toolbar :focus')).toHaveCSS('outline-style', 'solid');
    await viewOnly.click();
    await press(page, 'Control+Tab');
    await select(page, 'tab', b);
    await pageFocused('/b');
    await nativeKey('Tab', ['control']);
    await select(page, 'tab', a);
    await pageFocused('/a');
    await nativeKey('PageUp', ['control']);
    await select(page, 'tab', b);
    await pageFocused('/b');
    await nativeKey('5', ['control', 'alt']);
    await select(page, 'terminal', second);
    await expect(terminalInput(page)).toBeFocused();
    await press(page, 'Control+Alt+2');
    await select(page, 'vnc', vnc);
    await press(page, 'Control+Shift+Tab');
    await select(page, 'terminal', first);
    await expect(terminalInput(page)).toBeFocused();
    await press(page, 'Control+Shift+Tab');
    await select(page, 'terminal', second);
  }
  console.log('Desktop keyboard navigation follows reordered terminal, VNC, and browser rows in all themes.');

  await expect(terminalInput(page)).toBeFocused();
  await press(page, 'Tab');
  await press(page, 'Control+,');
  const settings = (await app.modal()).locator('#settings-dialog');
  await expect(settings.getByRole('radiogroup', { name: 'Color Mode' }).getByRole('radio', { checked: true })).toHaveCSS('outline-style', 'none');
  await expect(settings).toBeVisible();
  await press(settings.page(), 'Control+Shift+w');
  await expect(settings).toBeVisible();
  assert.equal((await app.state()).terminals.length, 2);
  await closeSettings(page);
  await expect(terminalInput(page)).toBeFocused();
  await press(page, 'Control+Shift+w');
  await waitState(s => !s.terminals.some(t => t.id === second));
  await select(page, 'tab', a);
  await pageFocused('/a');
  await nativeKey('W', ['control']);
  await waitState(s => browser(s)?.tabs.length === 1);
  await select(page, 'tab', b);
  await pageFocused('/b');
  await nativeKey('T', ['control', 'shift']);
  await waitState(s => browser(s)?.tabs.some(t => t.title === 'Fixture /a'));
  await pageFocused('/a');
  await application.evaluate(({ BrowserWindow }) => {
    globalThis.keyboardWindow = BrowserWindow.getAllWindows()[0];
    globalThis.keyboardAttention = [];
    globalThis.keyboardWindow.flashFrame = value => globalThis.keyboardAttention.push(value);
  });
  const focused = () => application.evaluate(() => globalThis.keyboardWindow.isFocused());
  const attention = () => application.evaluate(() => globalThis.keyboardAttention);
  const requestAttention = () => page.evaluate(async () => {
    window.bartizan.requestAttention();
    window.bartizan.requestAttention();
    await window.bartizan.capabilities();
  });
  await expect.poll(focused).toBe(true);
  await requestAttention();
  assert.deepEqual(await attention(), []);
  await application.evaluate(({ BrowserWindow }) => {
    globalThis.keyboardOtherWindow = new BrowserWindow();
    globalThis.keyboardOtherWindow.focus();
  });
  await expect.poll(focused).toBe(false);
  await application.evaluate(({ webContents }, url) => webContents.getAllWebContents()
    .find(contents => contents.getURL() === url).executeJavaScript("window.open('/popup'); void 0"), origin + '/a');
  const popup = browser(await waitState(s => browser(s)?.tabs.some(t => t.title === 'Fixture /popup' && !t.loading))).activeTab;
  await select(page, 'tab', popup);
  assert.equal(await focused(), false, 'A popup leaves the other window in front');
  await requestAttention();
  await expect.poll(attention).toEqual([true]);
  await application.evaluate(() => { globalThis.keyboardOtherWindow.destroy(); globalThis.keyboardWindow.focus(); });
  await expect.poll(attention).toEqual([true, false]);
  await row(page, 'tab', popup).click();
  await pageFocused('/popup');
  await nativeKey(',', ['control']);
  await expect(settings).toBeVisible();
  await closeSettings(page);

  await openSettings(page);
  await api('browser', workspace, 'close-workspace');
  await select(page, 'vnc', vnc);
  await expect(settings.locator(':focus')).toHaveCount(1);
  await closeSettings(page);
  await expect(page.locator('.vnc-surface:not([hidden]) canvas')).toBeFocused();

  const server = spawn(process.execPath, ['out/main/server.cjs', '--port', '0', '--config', config], {
    env: { ...process.env, BARTIZAN_DATA_DIR: join(directory, 'web-state') },
  });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  cleanup(() => server.kill());
  const url = await waitFor(() => /Bartizan listening on (http:\/\/\S+)/.exec(log)?.[1], 'web server');
  const web = await chromium.launch({ executablePath: process.env.BARTIZAN_CHROMIUM ?? '/usr/bin/chromium', chromiumSandbox: true });
  cleanup(() => web.close());
  const client = await web.newPage();
  await client.goto(url);
  await client.waitForFunction(() => window.bartizan);
  const webConnection = await client.evaluate(() => window.bartizan.connect({ profileId: 'fixture' }));
  const chip = row(client, 'connection', webConnection);
  await expect(chip).toHaveAttribute('data-status', 'connected');
  const chooseWebConnection = () => chip.locator('.connection-titles').click();
  await chooseWebConnection();
  await expect(terminalInput(client)).toBeFocused();
  const terminalRows = client.locator('[data-kind="terminal"]');
  await expect(terminalRows).toHaveCount(1);
  await press(client, 'Control+Shift+t');
  await expect(terminalRows).toHaveCount(2);
  await expect(terminalRows.last()).toHaveAttribute('aria-current', 'page');
  await press(client, 'Control+Alt+1');
  await expect(terminalRows.first()).toHaveAttribute('aria-current', 'page');
  await client.evaluate(() => {
    const composing = document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', code: 'Tab', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
    }));
    if (!composing) throw new Error('A composing key was consumed');
    window.bartizan.requestAttention();
  });
  await expect(terminalRows.first()).toHaveAttribute('aria-current', 'page');
  await press(client, 'Control+PageDown');
  await expect(terminalRows.last()).toHaveAttribute('aria-current', 'page');
  await press(client, 'Meta+,');
  await expect(client.locator('#settings-dialog')).toBeVisible();
  await press(client, 'Escape');
  await expect(terminalInput(client)).toBeFocused();
  await press(client, 'Control+Shift+w');
  await expect(terminalRows).toHaveCount(1);
  await expect(terminalInput(client)).toBeFocused();
  await press(client, 'Control+Shift+w');
  await expect(terminalRows).toHaveCount(0);
  await chooseWebConnection();
  await expect(client.getByRole('region', { name: 'Nothing Open' })).toBeVisible();
  await press(client, 'Control+Shift+t');
  await expect(terminalRows).toHaveCount(1);
  console.log('Web keyboard navigation, terminal commands, composition, and Settings passed.');
});
