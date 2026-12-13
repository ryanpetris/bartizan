import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { launch, menuHelpers, sshProfile, startSshd, waitFor, withDirectory } from './lib/harness.mjs';

const bell = '.terminal-bell';
const root = 'html';
const prefix = row => row.locator('.nav-label').evaluate(label => getComputedStyle(label, '::before').content.replaceAll(/"\s*"/g, ''));

async function checkNavigation(page, api, app) {
  const tip = () => app ? app.tooltip() : page;
  const menu = app?.menu ?? menuHelpers(async () => page);
  const item = (kind, id) => page.locator(`.nav-item[data-kind="${kind}"][data-id="${id}"]`);
  const seen = node => expect(node).toHaveAttribute('aria-current', 'page');
  const ring = async id => {
    const count = () => page.evaluate(id => window.rigOutputs[id] ?? 0, id);
    const before = await count();
    await api('input', id, "printf '\\007'\r");
    await expect.poll(count).toBe(before + 1);
  };
  await expect(page.locator('.connect')).toBeVisible();
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const newConnection = page.getByRole('button', { name: 'New Connection', exact: true });
  await home.press('Tab');
  await expect(newConnection).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(home).toBeFocused();
  await page.evaluate(() => {
    window.rigOutputs = {};
    window.bartizan.onEvent(event => {
      if (event.type !== 'data') return;
      window.rigOutputs[event.id] = (window.rigOutputs[event.id] ?? 0) + [...event.data].filter(c => c === '\x07').length;
    });
  });
  const connection = await api('connect', { profileId: 'rig' });
  const chip = page.locator(`.connection-chip[data-id="${connection}"] .connection-titles`);
  await expect(chip).toBeVisible();
  await home.press('Tab');
  await expect(chip).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(newConnection).toBeFocused();
  await chip.click();
  const first = page.locator('.nav-item[data-kind="terminal"]').first();
  await expect(first).toHaveAttribute('data-status', 'connected');
  const firstId = await first.getAttribute('data-id');
  await first.click();
  const closeTerminal = first.locator('..').locator('.row-close');
  assert.equal(await newConnection.getAttribute('data-tooltip-shortcut'), app ? 'Ctrl+Shift+N' : null);
  assert.equal(await closeTerminal.getAttribute('data-tooltip-shortcut'), app ? 'Ctrl+Shift+W' : null);
  await chip.click({ button: 'right' });
  await menu.shown();
  const newTerminal = await menu.item('New Terminal');
  await expect(newTerminal.locator('.menu-shortcut')).toHaveCount(app ? 1 : 0);
  if (app) await expect(newTerminal).toHaveAccessibleDescription('Ctrl+Shift+T');
  await menu.close();
  const secondId = await api('newTerminal', connection);
  const second = item('terminal', secondId);
  await expect(second).toHaveAttribute('data-status', 'connected');
  const extras = [];
  for (let i = 0; i < 8; i++) extras.push(await api('newTerminal', connection));

  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { theme });
    await expect(page.locator(root)).toHaveAttribute('data-theme', theme);
    await first.click();
    await page.mouse.move(400, 230);
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await settings.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(settings).toBeFocused();
    const settingsTip = (await tip()).getByRole('tooltip');
    await expect(settingsTip.locator('.tooltip-text')).toHaveText('Settings');
    await expect(settingsTip.locator('.tooltip-shortcut')).toHaveText('Ctrl+,');
    await page.keyboard.press('Escape');
    if (theme === 'rail') await page.getByRole('button', { name: 'Collapse Sidebar' }).click();
    const target = theme === 'rail' ? secondId : extras.at(-2);
    const background = item('terminal', target);

    await ring(firstId);
    await ring(target);
    await expect(first.locator(bell)).toHaveCount(0);
    await expect(background.locator(bell)).toBeVisible();
    await expect(background).toHaveAccessibleDescription('Terminal bell');
    await expect(background.locator(bell)).toHaveCSS('animation-name', 'none');
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(chip.locator(bell)).toBeVisible();
    await expect(chip).toHaveAccessibleDescription('Terminal bell');
    await chip.click();
    await seen(first);
    if (theme === 'rail') {
      await expect(background.locator(bell)).toBeInViewport();
      await background.click();
      await page.getByRole('button', { name: 'Expand Sidebar' }).click();
    } else {
      await expect(background).not.toBeInViewport({ ratio: 0.5 });
      const all = page.getByRole('button', { name: 'List All Items', exact: true });
      await expect(all.locator(bell)).toBeVisible();
      await all.click();
      await menu.shown();
      const entry = await menu.item(await background.locator('.nav-label').textContent());
      await expect(entry.locator(bell)).toBeVisible();
      await expect(entry).toHaveAccessibleDescription('Terminal bell · Ctrl+Alt+9');
      await expect(entry.locator('.menu-shortcut')).toHaveText('Ctrl+Alt+9');
      await entry.click();
    }
    await seen(background);
    await expect(background.locator(bell)).toHaveCount(0);
    await first.click();
    await expect(background.locator(bell)).toHaveCount(0);
    if (theme === 'console') {
      assert.match(await prefix(first), /^"1:"/);
      assert.match(await prefix(second), /^"2:"/);
      assert.equal(await prefix(item('terminal', extras.at(-1))), 'none');
      await page.keyboard.press('Control+Alt+2');
      await seen(second);
    }
  }

  await first.click();
  await ring(secondId);
  await expect(second.locator(bell)).toBeVisible();
  await api('closeTerminal', secondId);
  await expect(second).toHaveCount(0);
  await expect(page.locator('.items-menu').locator(bell)).toHaveCount(0);
  for (const id of extras) await api('closeTerminal', id);
  console.log('Rail, Tabs, and Console mark background bells and clear them when seen or closed. Keyboard focus shows Settings shortcuts.');
  return { connection, first, firstId, item, ring };
}

await withDirectory('navigation-electron', async (directory, cleanup) => {
  const sshd = await startSshd(directory, { config: 'ForceCommand /bin/sh\n' });
  cleanup(sshd.stop);
  const config = join(directory, 'config.yaml');
  await writeFile(config, `version: 1\ndefaults:\n  remote_sessions: false\nprofiles:\n  rig:\n${sshProfile(sshd)}`);
  const server = createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end('<title>Fixture</title><input value="Example">'); });
  await new Promise(resolve => server.listen(0, sshd.host, resolve));
  cleanup(() => { server.closeAllConnections(); server.close(); });
  const wm = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' });
  cleanup(() => wm.kill());
  await waitFor(() => execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' }).includes('window id #'), 'the window manager');
  const app = await launch(directory, config);
  cleanup(app.close);
  const { application, api, menu, page, waitState } = app;
  const resize = async width => {
    await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 600), width);
    await page.waitForFunction(width => innerWidth === width, width);
  };
  await resize(800);
  const { connection, first, firstId, item, ring } = await checkNavigation(page, api, app);
  await resize(1250);
  const session = await api('newBrowser', connection);
  const tab = (await waitState(s => s.workspaces[0]?.tabs[0], 'browser tab')).workspaces[0].tabs[0].id;
  await api('browser', session, 'navigate', tab, `http://${sshd.host}:${server.address().port}/`);
  await api('browser', session, 'new');
  const other = (await waitState(s => s.workspaces[0]?.tabs.length === 2, 'second browser tab')).workspaces[0].tabs.find(t => t.id !== tab).id;
  const vnc = await api('newVnc', connection, { host: sshd.host, port: server.address().port });
  await expect(item('vnc', vnc)).toBeAttached();
  for (const [number, row] of [[1, first], [2, item('tab', tab)], [3, item('tab', other)], [4, item('vnc', vnc)]]) {
    assert.match(await prefix(row), new RegExp(`^"${number}:"`));
    await first.click();
    await page.keyboard.press(`Control+Alt+${number}`);
    await expect(row).toHaveAttribute('aria-current', 'page');
  }
  assert.equal(await prefix(item('browser', session)), 'none');
  await item('tab', tab).click();
  await item('tab', tab).click({ button: 'right' });
  await menu.shown();
  await expect((await menu.item('Close Tab')).locator('.menu-shortcut')).toHaveText('Ctrl+W');
  await expect((await app.popup()).getByRole('menuitem', { name: 'Close Tab', exact: true })).toHaveCount(1);
  await expect((await menu.item('Reload')).locator('.menu-shortcut')).toHaveText('Ctrl+R');
  await expect(await menu.item('Reload')).toHaveAccessibleDescription('Ctrl+R');
  await menu.close();
  await item('tab', other).click({ button: 'right' });
  await menu.shown();
  await expect((await menu.item('Close Tab')).locator('.menu-shortcut')).toHaveCount(0);
  await expect((await menu.item('Reload')).locator('.menu-shortcut')).toHaveCount(0);
  await menu.close();
  await page.locator('.browser-toolbar').getByRole('button', { name: 'New Tab', exact: true }).hover();
  await expect((await app.tooltip()).locator('.tooltip-shortcut')).toHaveText('Ctrl+T');
  const address = page.getByRole('combobox', { name: 'Address', exact: true });
  await address.fill('Field');
  await address.press('Control+z');
  await address.press('Control+y');
  await expect(address).toHaveValue('Field');
  await address.click({ button: 'right' });
  await menu.shown();
  await expect((await menu.item('Redo')).locator('.menu-shortcut')).toHaveText('Ctrl+Y');
  await expect((await menu.item('Copy')).locator('.menu-shortcut')).toHaveText('Ctrl+C');
  await expect((await menu.item('Copy Address')).locator('.menu-shortcut')).toHaveCount(0);
  await menu.close();

  const native = command => application.evaluate(({ BrowserWindow }, command) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (command === 'install') {
      globalThis.rigFlashes = [];
      const flash = window.flashFrame.bind(window);
      window.flashFrame = active => { globalThis.rigFlashes.push(active); flash(active); };
    } else if (command === 'blur') window.minimize();
    else if (command === 'focus') { window.restore(); window.focus(); window.webContents.focus(); }
    return { focused: window.isFocused(), flashes: globalThis.rigFlashes };
  }, command);
  await native('install');
  await expect.poll(async () => (await native()).focused).toBe(true);
  await item('tab', tab).click();
  await api('browser', session, 'focus', tab);
  await expect.poll(() => application.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toContain(`:${server.address().port}/`);
  await ring(firstId);
  await expect(first.locator(bell)).toBeVisible();
  assert.equal((await native()).flashes.includes(true), false, 'An embedded page can focus without the app losing focus');
  await first.click();
  const background = await api('newTerminal', connection);
  await expect(item('terminal', background)).toHaveAttribute('data-status', 'connected');
  await native('blur');
  await expect.poll(async () => (await native()).focused).toBe(false);
  await ring(firstId);
  await expect.poll(async () => (await native()).flashes.filter(Boolean)).toEqual([true]);
  await ring(background);
  await expect(item('terminal', background).locator(bell)).toHaveCount(1);
  await native('focus');
  await expect.poll(async () => (await native()).flashes).toEqual([true, false]);
  await expect(first.locator(bell)).toHaveCount(0);
  assert.deepEqual(app.errors, []);
  console.log('Electron applies ordinal keys to mixed items, shows context-specific hints, and signals the native window only when unfocused.');
});

await withDirectory('navigation-web', async (directory, cleanup) => {
  const sshd = await startSshd(directory, { config: 'ForceCommand /bin/sh\n' });
  cleanup(sshd.stop);
  const config = join(directory, 'config.yaml');
  await writeFile(config, `version: 1\ndefaults:\n  remote_sessions: false\nprofiles:\n  rig:\n${sshProfile(sshd)}`);
  const server = spawn(process.execPath, ['out/main/server.cjs', '--port', '0', '--config', config], { env: { ...process.env, BARTIZAN_DATA_DIR: join(directory, 'state') } });
  cleanup(() => server.kill());
  let log = '';
  server.stdout.on('data', text => { log += text; });
  const url = await waitFor(() => /Bartizan listening on (http:\/\/\S+)/.exec(log)?.[1], 'web server');
  const browser = await chromium.launch({ executablePath: process.env.BARTIZAN_CHROMIUM ?? '/usr/bin/chromium', chromiumSandbox: true });
  cleanup(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const api = (name, ...args) => page.evaluate(({ name, args }) => window.bartizan[name](...args), { name, args });
  await checkNavigation(page, api);
  assert.deepEqual(errors, []);
  console.log('Web applies ordinal keys and runs the bell presentation without native attention.');
});
