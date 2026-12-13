// Uses the native window controls under Openbox, which draws them on the right.
import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launch, sshProfile, startSshd, waitFor, withDirectory } from './lib/harness.mjs';
import { openSettings, closeSettings } from './lib/settings.mjs';

await withDirectory('titlebar', async (directory, cleanup) => {
  const wm = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' });
  cleanup(() => wm.kill());
  await waitFor(() => execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' }).includes('window id #'), 'the window manager');
  const sshd = await startSshd(directory);
  cleanup(sshd.stop);
  const config = join(directory, 'config.yaml');
  await writeFile(config, `version: 1\nprofiles:\n  fixture:\n${sshProfile(sshd)}`);
  const app = await launch(directory, config);
  let closed = false;
  cleanup(() => closed || app.close());
  const { application, page, api, errors } = app;
  const pointer = (...args) => execFileSync('xdotool', args.map(String), { stdio: 'pipe' });
  const bounds = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  const windowState = () => application.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; return { maximized: window.isMaximized(), minimized: window.isMinimized() }; });
  const windowId = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readUInt32LE(0));
  await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true);
  pointer('windowactivate', '--sync', windowId);
  const overlay = () => page.evaluate(() => {
    const { x, width, height } = navigator.windowControlsOverlay.getTitlebarAreaRect();
    return { x, width, height, innerWidth, visible: navigator.windowControlsOverlay.visible };
  });
  await expect.poll(async () => (await overlay()).visible).toBe(true);
  const contentWidth = async () => (await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds())).width;
  // The page's width, and then its overlay area, follow a change of window size later than the window; the area has
  // settled once the page has the window's width and two reads of the area agree.
  let start;
  await expect.poll(async () => {
    const previous = start;
    start = await overlay();
    return start.innerWidth === await contentWidth() && previous?.width === start.width;
  }).toBe(true);
  assert.equal(start.x, 0);
  const controls = start.innerWidth - start.width;
  assert.ok(controls > 60);
  /** Clicks a native control: 0 minimizes, 1 maximizes or restores, 2 closes. */
  const nativeButton = async index => {
    let area;
    await expect.poll(async () => {
      area = await overlay();
      return area.innerWidth === await contentWidth() && area.innerWidth - area.width === controls;
    }).toBe(true);
    pointer('mousemove', '--window', windowId, Math.round(area.width + controls * (index + 0.5) / 3), Math.round(area.height / 2), 'click', 1);
  };
  /** Presses at a window position and moves the pointer in steps. */
  const drag = async (x, y, dx, dy) => {
    pointer('mousemove', '--window', windowId, x, y, 'mousedown', 1);
    for (let step = 0; step < 10; step++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      pointer('mousemove_relative', '--sync', dx, dy);
    }
    pointer('mouseup', 1);
  };

  for (const appearance of ['light', 'dark', 'system']) {
    await api('settings', { appearance });
    const dark = await application.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
    await expect.poll(() => page.locator('.rail-topbar').evaluate(node => getComputedStyle(node).backgroundColor)).toBe(dark ? 'rgb(26, 28, 35)' : 'rgb(252, 252, 253)');
    assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), dark);
    assert.equal((await overlay()).height, 44);
  }
  console.log('The title bar follows the light, dark and system appearance.');

  // The page resizes after the window state changes, so each click waits until the page has its new width.
  const modal = await openSettings(page);
  const normal = (await overlay()).innerWidth;
  await nativeButton(1);
  await expect.poll(windowState).toEqual({ maximized: true, minimized: false });
  await expect.poll(async () => (await overlay()).innerWidth).toBeGreaterThan(normal);
  await nativeButton(1);
  await expect.poll(windowState).toEqual({ maximized: false, minimized: false });
  await expect.poll(async () => (await overlay()).innerWidth).toBe(normal);
  await nativeButton(0);
  await expect.poll(windowState).toEqual({ maximized: false, minimized: true });
  pointer('windowmap', windowId, 'windowactivate', '--sync', windowId);
  await expect.poll(windowState).toEqual({ maximized: false, minimized: false });
  const before = await bounds();
  await drag(Math.round((await overlay()).width / 2), 20, 8, 5);
  await expect.poll(async () => { const after = await bounds(); return after.x !== before.x || after.y !== before.y; }).toBe(true);
  await expect(modal).toBeVisible();
  await closeSettings(page);
  const moved = await bounds();
  await drag(Math.round(moved.width / 2), moved.height - 1, 0, 4);
  await expect.poll(async () => (await bounds()).height).toBeGreaterThan(moved.height);
  console.log('Native minimize, maximize and restore work, and the title bar drags the window and its edge resizes it.');

  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  for (const zoom of [1, 1.25, 0.8]) {
    await application.evaluate(({ BrowserWindow }, zoom) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(800, 600); window.webContents.setZoomFactor(zoom); }, zoom);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const add = page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true });
    await add.click();
    const dialogs = await app.modal();
    await page.locator('.connect').getByRole('button', { name: 'New Profile', exact: true }).click();
    await expect(dialogs.locator('#connection-dialog')).toBeVisible();
    await dialogs.getByRole('button', { name: 'Cancel', exact: true }).click();
    for (const control of [add, settings]) {
      assert.equal(await control.evaluate(node => {
        const bounds = node.getBoundingClientRect(), area = navigator.windowControlsOverlay.getTitlebarAreaRect();
        return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight && (bounds.top >= area.bottom || bounds.right <= area.right);
      }), true, `Application controls stay clear of the native controls at ${zoom}x`);
    }
    await openSettings(page);
    await closeSettings(page);
    await expect(settings).toBeFocused();
  }
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.reload();
  await expect(page.locator('.rail-topbar')).toBeVisible();
  assert.deepEqual(errors, []);
  console.log('Application controls stay usable beside the native controls at every zoom level and after a reload.');

  // The click that brings the window to the front, and the further clicks of a run that opened the dialog, leave it open; a
  // click straight after the first dismisses it.
  const dialogs = await app.modal();
  const panel = dialogs.locator('#errors-dialog');
  const errorsButton = page.locator('.rail').getByRole('button', { name: 'Errors', exact: true });
  const presses = () => dialogs.evaluate(() => window.rigPresses.splice(0));
  // Each press records its click count and whether the panel was open when it arrived.
  await dialogs.evaluate(() => {
    window.rigPresses = [];
    addEventListener('mousedown', event => window.rigPresses.push([event.detail, document.getElementById('errors-dialog').open]), true);
  });
  await errorsButton.click();
  await expect(panel).toBeVisible();
  const main = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id);
  const other = await application.evaluate(({ BrowserWindow }) => {
    const other = new BrowserWindow({ x: 1300, y: 750, width: 200, height: 150 });
    return { id: other.id, handle: other.getNativeWindowHandle().readUInt32LE(0) };
  });
  pointer('windowactivate', '--sync', other.handle);
  // One xdotool run times both clicks, so the second continues the run of the first within the double-click interval,
  // and comes late enough not to count as the click that brought the window to the front.
  pointer('mousemove', '--window', windowId, 30, 300, 'click', 1, 'sleep', 0.3, 'click', 1);
  await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id)).toBe(main);
  await expect(panel).toBeHidden();
  assert.deepEqual(await presses(), [[1, true], [2, true]]);
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).destroy(), other.id);
  const place = await errorsButton.boundingBox();
  pointer('mousemove', '--window', windowId, Math.round(place.x + place.width / 2), Math.round(place.y + place.height / 2), 'click', '--repeat', 3, '--delay', 120, 1);
  await expect(panel).toBeVisible();
  await page.waitForTimeout(300);
  await expect(panel).toBeVisible();
  assert.deepEqual(await presses(), [[2, true], [3, true]]);
  await dialogs.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  console.log('The click that brings the window to the front, and a triple click that opens a dialog, leave the dialog open; an immediate second click dismisses it.');

  // Closing the minimized window with a live connection restores it, still maximized, to ask; the native close button asks as well.
  await api('connect', { profileId: 'fixture' });
  await app.waitState(s => s.connections[0]?.status === 'connected', 'connection');
  const quit = dialogs.locator('#quit-dialog');
  await nativeButton(1);
  await expect.poll(windowState).toEqual({ maximized: true, minimized: false });
  await nativeButton(0);
  await expect.poll(async () => (await windowState()).minimized).toBe(true);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await expect.poll(windowState).toEqual({ maximized: true, minimized: false });
  await expect(quit).toBeVisible();
  await dialogs.keyboard.press('Escape');
  await expect(quit).toBeHidden();
  await openSettings(page);
  await nativeButton(2);
  await expect(quit).toBeVisible();
  const exited = application.waitForEvent('close');
  await quit.getByRole('button', { name: 'Quit', exact: true }).click();
  await exited;
  closed = true;
  console.log('Closing the minimized window with a live connection restores it, still maximized, and asks to quit; the native close button asks, and Quit exits.');
});
