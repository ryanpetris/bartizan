import { expect } from '@playwright/test';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { withDirectory, startSshd, sshProfile, launch, waitFor, writeConfig } from './lib/harness.mjs';
import { openSettings, closeSettings } from './lib/settings.mjs';

const controls = ['New Connection', 'Errors', 'Settings', 'Connection Details'];

await withDirectory('themes', async (directory, cleanup) => {
  const manifestFile = join(directory, 'themes.mjs');
  await build({ entryPoints: [fileURLToPath(new URL('../../src/themes/index.ts', import.meta.url))], outfile: manifestFile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error' });
  const { themes, themeIds } = await import(pathToFileURL(manifestFile).href);
  const http = createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end('<title>Fixture</title><body style="background: #246">Fixture</body>'); });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup(() => { http.closeAllConnections(); http.close(); });
  const sshd = await startSshd(directory, { config: 'ForceCommand /bin/sh\n' });
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { rig: { ...sshProfile(sshd), name: 'Fixture' } });
  // The native window controls take their strip only under a window manager.
  const wm = spawn('openbox', ['--sm-disable'], { stdio: 'ignore' });
  cleanup(() => wm.kill());
  await waitFor(() => execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' }).includes('window id #'), 'the window manager');
  const app = await launch(directory, config);
  cleanup(app.close);
  const { application, page, api, waitState, recordOutput, output, errors } = app;
  await expect(page.locator('.connect')).toBeVisible();
  application.on('window', child => child.on('pageerror', error => errors.push(error.message)));
  await page.addInitScript(() => {
    window.rigPaintedThemes = [];
    const sample = () => {
      if (document.querySelector('#app')?.children.length) window.rigPaintedThemes.push(document.documentElement.dataset.theme);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await recordOutput();
  const connection = await api('connect', { profileId: 'rig' });
  const terminal = (await waitState(s => s.terminals[0]?.status === 'connected', 'terminal')).terminals[0].id;
  await waitFor(async () => (await output(terminal)).includes('$ '), 'shell prompt');
  const session = await api('newBrowser', connection);
  const tab = (await waitState(s => s.workspaces[0]?.tabs[0], 'tab')).workspaces[0].tabs[0].id;
  await api('browser', session, 'navigate', tab, `http://127.0.0.1:${http.address().port}/`);
  await waitState(s => s.workspaces[0].tabs[0].title === 'Fixture' && !s.workspaces[0].tabs[0].loading, 'page');
  const box = locator => locator.evaluate(node => { const r = node.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.floor(r.width), height: Math.floor(r.height), right: r.right, bottom: r.bottom }; });
  /**
   * Opens terminals until the windows or tabs run past `strip`, whose items scroll in `scroller`, then checks that the
   * connection's pages and commands stay in view with Add at the strip's end, and that the list of every item shows
   * exactly while the items run past the room they would have without it: widening the window by less than they run
   * past it with the list in place, or closing the terminal that made them run past, takes the list away, and neither
   * state flickers. Choosing from the list shows the item, scrolls it into sight and focuses it. Each browser session
   * heads its tabs by its name; beside a second unnamed session, whose tabs share the first's page title at other
   * addresses, two of them at the same one, the two names take numbers and every tab shows its address, the two at the
   * same one numbered. The terminals and that session close again.
   */
  const overflow = async (strip, scroller, add) => {
    const list = page.getByRole('button', { name: 'List All Items', exact: true });
    const base = page.locator(`[data-kind="terminal"][data-id="${terminal}"]`);
    const overflows = () => strip.evaluate(node => node.hasAttribute('data-overflows'));
    // The list shows or not, and stays so for some frames.
    const settled = async shows => {
      if (shows) await expect(list).toBeVisible();
      else await expect(list).toBeHidden();
      const seen = await strip.evaluate(node => new Promise(resolve => {
        const states = [];
        const frame = () => {
          states.push(node.hasAttribute('data-overflows') && getComputedStyle(document.querySelector('.items-menu')).display !== 'none');
          if (states.length < 12) requestAnimationFrame(frame);
          else resolve([...new Set(states)]);
        };
        requestAnimationFrame(frame);
      }));
      assert.deepEqual(seen, [shows], `the list ${shows ? 'stays' : 'stays away'}`);
      if (!shows) assert.ok(await scroller.evaluate(node => node.scrollWidth <= node.clientWidth), 'the items fit without the list');
    };
    // An item in sight lies within the scroller. The scroller scrolls by whole pixels while the items' widths can be
    // fractional, so an item at its end can stay clipped by less than a pixel.
    const inSight = item => expect.poll(() => Promise.all([item, scroller].map(node => node.evaluate(node => { const r = node.getBoundingClientRect(); return [r.left, r.right]; })))
      .then(([[left, right], [start, end]]) => left >= start - 1 && right <= end + 1), 'the item lies in sight').toBe(true);
    const resize = async width => {
      await application.evaluate(({ BrowserWindow }, width) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(width, window.getSize()[1]); }, width);
      await page.waitForFunction(width => innerWidth === width, width);
    };
    await base.click();
    await settled(false);
    const extra = [];
    while (!await overflows()) {
      assert.ok(extra.length < 24, 'The items run past the strip');
      extra.push(await api('newTerminal', connection));
      await waitState(s => s.terminals.some(t => t.id === extra.at(-1)), 'another terminal');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    await settled(true);
    for (const name of ['Add Fixture', 'List All Items', 'Connection Details', 'Disconnect Fixture']) await expect(page.getByRole('button', { name, exact: true }).first(), name).toBeInViewport({ ratio: 1 });
    assert.ok(Math.abs((await strip.evaluate(node => node.getBoundingClientRect().right)) - (await add.evaluate(node => node.getBoundingClientRect().left))) <= 1, 'Add follows the strip');
    const width = await page.evaluate(() => innerWidth);
    const past = await scroller.evaluate(node => node.scrollWidth - node.clientWidth);
    assert.ok(past > 1, 'the items run past the strip with the list in place');
    await resize(width + past - 1);
    await settled(false);
    await resize(width);
    await settled(true);
    const last = page.locator(`[data-kind="terminal"][data-id="${extra.at(-1)}"]`);
    const origin = `http://127.0.0.1:${http.address().port}`;
    const other = await api('newBrowser', connection);
    const otherTabs = s => s.workspaces.find(w => w.id === other)?.tabs ?? [];
    const second = otherTabs(await waitState(s => otherTabs(s).length, 'the second session'))[0].id;
    await api('browser', other, 'navigate', second, `${origin}/second`);
    await api('browser', other, 'new', undefined, `${origin}/third`);
    await api('browser', other, 'new', undefined, `${origin}/third`);
    const [third, copy] = otherTabs(await waitState(s => otherTabs(s).length === 3 && otherTabs(s).every(t => t.title === 'Fixture' && !t.loading), 'the second session\'s pages')).filter(t => t.id !== second).map(t => t.id);
    await base.click();
    await list.click();
    const sessionName = await page.locator(`[data-kind="browser"][data-id="${session}"] .nav-label`).textContent();
    assert.equal(await page.locator(`[data-kind="browser"][data-id="${other}"] .nav-label`).textContent(), sessionName, 'the sessions share a name');
    const [firstName, secondName] = [`${sessionName} 1`, `${sessionName} 2`];
    const [firstLabel, secondLabel, thirdLabel, copyLabel] = ['/', '/second', '/third 1', '/third 2'].map(path => `Fixture · ${origin}${path}`);
    const labels = await app.menu.shown();
    assert.deepEqual(labels.slice(labels.indexOf(firstName), labels.indexOf(firstName) + 2), [firstName, firstLabel], 'the first session heads its tab by its numbered name');
    assert.deepEqual(labels.slice(labels.indexOf(secondName), labels.indexOf(secondName) + 4), [secondName, secondLabel, thirdLabel, copyLabel], 'the second session heads its tabs, which show their addresses');
    const firstTabItem = await app.menu.item(firstLabel);
    await expect(firstTabItem.locator('.menu-shortcut')).toHaveText('Ctrl+Alt+2');
    await expect(firstTabItem).toHaveAccessibleDescription(`${firstName} · Ctrl+Alt+2`);
    for (const [label, name] of [[firstLabel, firstName], [secondLabel, secondName], [thirdLabel, secondName], [copyLabel, secondName]]) {
      const entry = await app.menu.item(label);
      const shortcut = await entry.locator('.menu-shortcut').allTextContents();
      await expect(entry).toHaveAccessibleDescription([name, ...shortcut].join(' · '));
      await expect((await app.menu.item(label)).locator('.menu-label'), 'an addressed tab wraps').toHaveAttribute('data-wrap', 'true');
    }
    await expect((await app.menu.item(firstName)).locator('.menu-label'), 'other items stay on one line').not.toHaveAttribute('data-wrap');
    await app.menu.choose(await last.locator('.nav-label').textContent());
    await expect(last).toHaveAttribute('aria-current', 'page');
    await inSight(last);
    await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
    await list.click();
    await app.menu.choose(firstName);
    await expect(page.locator(`[data-kind="tab"][data-id="${tab}"]`)).toHaveAttribute('aria-current', 'page');
    await inSight(page.locator(`[data-kind="tab"][data-id="${tab}"]`));
    for (const [label, workspace, id] of [[secondLabel, other, second], [copyLabel, other, copy], [thirdLabel, other, third], [firstLabel, session, tab], [secondLabel, other, second]]) {
      await list.click();
      await app.menu.choose(label);
      await expect(page.locator(`[data-kind="tab"][data-id="${id}"]`)).toHaveAttribute('aria-current', 'page');
      await waitState(s => s.workspaces.find(w => w.id === workspace)?.activeTab === id, 'the chosen tab active');
      await inSight(page.locator(`[data-kind="tab"][data-id="${id}"]`));
    }
    await api('browser', other, 'close-workspace');
    await waitState(s => !s.workspaces.some(w => w.id === other), 'the second session closed');
    await base.click();
    await api('closeTerminal', extra.at(-1));
    await waitState(s => !s.terminals.some(t => t.id === extra.at(-1)), 'the last terminal closed');
    await settled(false);
    for (const id of extra.slice(0, -1)) await api('closeTerminal', id);
    await waitState(s => !s.terminals.some(t => extra.includes(t.id)), 'the extra terminals closed');
    await settled(false);
  };
  const pageViews = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.filter(view => view.getVisible()).map(view => ({ url: view.webContents.getURL(), ...view.getBounds() })));
  /** The tooltip overlay's place, whether it shows, and how many page views lie below it. */
  const tooltipView = () => application.evaluate(async ({ BrowserWindow }) => {
    const children = BrowserWindow.getAllWindows()[0].contentView.children;
    for (const [index, view] of children.entries())
      if (view.webContents.getURL() === 'about:blank' && await view.webContents.executeJavaScript("document.documentElement.classList.contains('overlay-tooltip')"))
        return { ...view.getBounds(), visible: view.getVisible(), above: children.slice(0, index).filter(other => other.getVisible() && /^https?:/.test(other.webContents.getURL())).length };
  });
  const overlayWith = selector => waitFor(async () => { for (const candidate of application.windows()) if (candidate !== page && await candidate.evaluate(selector => document.documentElement.classList.contains('overlay') && document.querySelector(selector) !== null, selector).catch(() => false)) return candidate; }, `overlay with ${selector}`);

  for (const [iteration, id] of [...themeIds, 'rail'].entries()) {
    const theme = themes[id];
    const chip = page.locator(`.connection-chip[data-id="${connection}"] .connection-titles`);
    const showTerminal = async () => {
      await chip.click();
      await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
    };
    await showTerminal();
    await expect(page.locator('.terminal-surface:not([hidden]) .xterm-screen')).toBeVisible();
    const keptSelectors = ['main.main', '.terminal-view', '.browser-view', '.terminal-surface:not([hidden]) .xterm-screen'];
    for (const selector of keptSelectors) await page.locator(selector).evaluate(node => { node.rigKept = true; });
    const dialog = await openSettings(page);
    if (id === 'tabs') {
      await dialog.getByRole('radiogroup', { name: 'Theme', exact: true }).getByRole('radio', { checked: true }).focus();
      await dialog.page().keyboard.press('ArrowRight');
      await expect(dialog.getByRole('radio', { name: theme.name, exact: true })).toBeFocused();
    } else await dialog.getByRole('radio', { name: theme.name, exact: true }).click();
    await expect(dialog.getByRole('radio', { name: theme.name, exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.waitForFunction(id => document.documentElement.dataset.theme === id, id);
    await expect.poll(async () => parse(await readFile(join(config, 'settings.yaml'), 'utf8')).ui?.theme ?? 'rail').toBe(id);
    const headerMask = page.locator('.modal-probe');
    const tint = await dialog.evaluate(node => getComputedStyle(node, '::backdrop').backgroundColor);
    assert.notEqual(tint, 'rgba(0, 0, 0, 0)');
    await expect(headerMask).toHaveCSS('background-color', tint);
    await expect(headerMask).toHaveCSS('pointer-events', 'none');
    await expect.poll(async () => (await box(headerMask)).height).toBe(theme.controls.height + (id === 'tabs' ? 0 : 1));
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(headerMask).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect.poll(() => page.evaluate(() => navigator.windowControlsOverlay.getTitlebarAreaRect().height), `${id}: the window controls take the theme's height`).toBe(theme.controls.height);

    // Home shows the home page, keeping focus, with none of what belongs to a connection.
    const home = page.getByRole('button', { name: 'Home', exact: true });
    const furniture = page.locator('.rail-panel, .tabs-strip, .console-windows:not([hidden])');
    await home.click();
    const homeView = page.getByRole('region', { name: 'Bartizan', exact: true });
    await expect(homeView).toBeVisible();
    await expect(home).toHaveAttribute('aria-current', 'page');
    await expect(home).toBeFocused();
    await expect(furniture).toHaveCount(0);
    await expect(homeView.getByRole('heading', { name: 'Bartizan', exact: true })).toBeVisible();
    await expect(homeView.getByRole('button', { name: 'Show Fixture', exact: true })).toBeInViewport();
    assert.equal(await page.evaluate(() => document.title), 'Bartizan', `${id}: the window is titled for the home page`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, `${id}: the home page fits the window`);
    // The theme's New Connection shows Connect in place of the connection in view, keeping none of its items, and its
    // profile icon is the connection's badge.
    const add = page.getByRole('button', { name: 'New Connection', exact: true });
    // The surface restores the last item; a tab chip can pick a different tab in the same browser.
    const card = homeView.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Show Fixture', exact: true }) });
    const tabRow = tabId => page.locator(`[data-kind="tab"][data-id="${tabId}"]`);
    await api('browser', session, 'new');
    const withBlank = await waitState(s => s.workspaces.find(w => w.id === session)?.tabs.length === 2, 'a second tab on the card');
    const blank = withBlank.workspaces.find(w => w.id === session).tabs.find(t => t.id !== tab);
    const item = card.getByRole('button', { name: 'Fixture', exact: true });
    const label = card.locator('.home-card-label');
    const bounds = await card.boundingBox();
    const surface = { x: bounds.x + bounds.width - 12, y: bounds.y + bounds.height - 10 };
    await page.mouse.move(1, 1);
    const labelColor = await label.evaluate(el => getComputedStyle(el).color);
    const background = await card.evaluate(el => getComputedStyle(el).backgroundImage);
    const itemFill = await item.evaluate(el => getComputedStyle(el).backgroundColor);
    await page.mouse.move(surface.x, surface.y);
    await expect(card).not.toHaveCSS('background-image', background);
    await label.hover();
    await expect(label).toHaveCSS('color', labelColor);
    await item.hover();
    await expect(card).toHaveCSS('background-image', background);
    await expect(item).not.toHaveCSS('background-color', itemFill);
    await item.click();
    await expect(tabRow(tab)).toHaveAttribute('aria-current', 'page');
    if (theme.axis === 'horizontal') {
      const active = await box(tabRow(tab));
      const source = await box(tabRow(blank.id));
      await page.mouse.move(source.x + 12, source.y + 8);
      await page.mouse.down();
      await page.mouse.move(active.x + 6, active.y + active.height / 2);
      const overlay = await app.tooltip();
      const marker = await box(overlay.locator('.drop-marker'));
      assert.ok(Math.abs(marker.x - active.x) <= 2);
      assert.ok(marker.height >= active.height);
      const copy = await box(overlay.locator('.drag-preview .nav-item'));
      assert.equal(copy.width, source.width);
      assert.equal(copy.height, source.height);
      assert.ok(Math.abs(copy.x - (active.x + 6 - 12)) <= 1);
      assert.ok(Math.abs(copy.y - (active.y + active.height / 2 - 8)) <= 1);
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect(overlay.locator('.drag-layer')).toHaveCount(0);
    }
    await home.click();
    await homeView.getByRole('button', { name: blank.title, exact: true }).press('Enter');
    await expect(tabRow(blank.id)).toHaveAttribute('aria-current', 'page');
    await home.click();
    await page.mouse.click(surface.x, surface.y);
    await expect(tabRow(blank.id)).toHaveAttribute('aria-current', 'page');
    await home.click();
    await homeView.getByRole('button', { name: 'Fixture', exact: true }).click();
    await api('browser', session, 'close', blank.id);
    await waitState(s => s.workspaces.find(w => w.id === session)?.tabs.length === 1, 'one tab on the card');
    await expect(page.locator(`[data-kind="tab"][data-id="${tab}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(furniture).toHaveCount(1);
    await add.click();
    const connect = page.locator('.connect');
    await expect(add).toHaveAttribute('aria-current', 'page');
    await expect(home).not.toHaveAttribute('aria-current');
    await expect(furniture).toHaveCount(0);
    // The bar over the view names the page, without a connection's status beside it.
    await expect(page.locator('h1#view-title')).toHaveText('Connect');
    await expect(page.locator('.titlebar-marker')).toBeHidden();
    assert.equal(await page.evaluate(() => document.title), 'Connect — Bartizan', `${id}: the window is titled for the page`);
    await expect(connect.locator('.profile-item .identicon')).toBeVisible();
    const profilePattern = await connect.locator('.profile-item .identicon').innerHTML();
    const badgeIcon = chip.locator('.identicon');
    assert.equal(await badgeIcon.innerHTML(), profilePattern, `${id}: the badge matches the profile icon`);
    if (id === 'rail') await expect(badgeIcon).toBeVisible();
    else await expect(badgeIcon).toBeHidden();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, `${id}: Connect fits the window`);
    const [view, toolbar, list] = await Promise.all([connect, connect.locator('.page-toolbar'), connect.locator('.picker-list')].map(box));
    assert.ok(Math.abs(toolbar.x - list.x) <= 1 && Math.abs(toolbar.width - list.width) <= 1, `${id}: Connect's toolbar and results align`);
    const middle = ({ x, width }) => x + width / 2;
    assert.ok(Math.abs(middle(view) - middle(list)) <= 1, `${id}: Connect's results are centered`);
    // An open connection's Rail badge draws its icon in a colour of its own; the current badge keeps the accent's.
    const inks = () => badgeIcon.evaluate(icon => [getComputedStyle(icon).color, getComputedStyle(icon.closest('.connection-titles')).color]);
    if (id === 'rail') {
      const [icon, badge] = await inks();
      assert.notEqual(icon, badge, `${id}: an open badge's icon has its own colour`);
    }
    await chip.click();
    await expect(connect).toBeHidden();
    await expect(add).not.toHaveAttribute('aria-current');
    if (id === 'rail') {
      const [icon, badge] = await inks();
      assert.equal(icon, badge, `${id}: the current badge's icon keeps the badge's colour`);
    }

    // The terminal keeps its screen, and the view is labelled by the theme's one heading.
    await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
    await expect(page.locator('.terminal-surface:not([hidden]) .xterm-screen')).toBeVisible();
    for (const selector of keptSelectors) assert.equal(await page.locator(selector).evaluate(node => node.rigKept === true), true, `${id}: ${selector} stays mounted`);
    assert.equal(await page.locator('.terminal-surface:not([hidden]) .xterm-screen').evaluate(screen => screen.clientWidth > 300 && screen.clientHeight > 200), true, `${id}: the terminal fits`);
    if (iteration === themeIds.length) {
      for (const property of ['--console-font', '--console-bottom']) assert.equal(await page.evaluate(property => document.documentElement.style.getPropertyValue(property), property), '');
      for (const candidate of application.windows()) if (candidate !== page) await expect(candidate.locator('[data-sonner-toast]')).toHaveCount(0);
    }
    await expect(page.locator('h1#view-title')).toHaveCount(1);
    await expect(page.locator('h1#view-title')).toContainText('Fixture');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, `${id} fits the window`);

    if (theme.toasts.overlay) {
      const message = `Terminal notification in ${id}`;
      await api('reportError', { source: 'rig', message });
      const surface = await overlayWith('[data-sonner-toast]');
      await expect(surface.locator('[data-sonner-toast]').filter({ hasText: message })).toBeVisible();
      await page.keyboard.press('Control+Shift+f');
      const toast = page.locator('[data-sonner-toast]').filter({ hasText: message });
      await expect(toast).toBeVisible();
      await page.getByRole('button', { name: 'Close Find' }).click();
      await expect(surface.locator('[data-sonner-toast]').filter({ hasText: message })).toBeVisible();
      await home.click();
      await expect(toast).toBeVisible();
      const below = control => expect.poll(async () => (await box(toast)).y > (await box(control)).bottom).toBe(true);
      await below(card);
      await card.locator('.home-card-head').click();
      await page.locator('.nav-item[data-kind="remote"]').click();
      await below(page.locator('.remote-sessions .page-toolbar'));
      await add.click();
      await below(connect.locator('.page-toolbar'));
      await toast.getByRole('button', { name: 'Dismiss' }).click();
      await showTerminal();
    }

    // Every command is on show inside the window and clear of the native window controls.
    const overlay = await page.evaluate(() => { const area = navigator.windowControlsOverlay.getTitlebarAreaRect(); return { left: area.x + area.width, height: area.height, visible: navigator.windowControlsOverlay.visible }; });
    // Terminals and browser sessions open from the connection's Add menu.
    for (const name of [...controls, 'Add Fixture']) {
      const control = page.getByRole('button', { name, exact: true }).first();
      await expect(control, `${id}: ${name}`).toBeVisible();
      const bounds = await box(control);
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.right <= 1250 && bounds.bottom <= 820, `${id}: ${name} is inside the window`);
      if (overlay.visible) assert.ok(bounds.right <= overlay.left || bounds.y >= overlay.height, `${id}: ${name} is clear of the window controls`);
    }

    // Lists run the way the manifest says, for the Move commands and the arrow keys.
    await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click({ button: 'right' });
    const labels = (await app.menu.shown()).map(label => label.replace(' (disabled)', ''));
    assert.deepEqual(labels.filter(label => label.startsWith('Move ')), theme.axis === 'horizontal' ? ['Move Left', 'Move Right'] : ['Move Up', 'Move Down'], id);
    // The commands that close come last, apart from the rest.
    assert.deepEqual(labels.slice(-3), ['-', 'Close', 'Close Other Terminals'], id);
    // The menu takes the theme's look: Console's is a ruled box in the terminal font.
    const look = await (await app.popup()).evaluate(() => { const style = getComputedStyle(document.querySelector('.menu')); return { radius: style.borderRadius, font: style.fontFamily, background: style.backgroundColor }; });
    assert.equal(look.radius, id === 'console' ? '0px' : '10px', `${id}: menu corners`);
    assert.equal(look.font.includes('Mono'), id === 'console', `${id}: menu font`);
    assert.notEqual(look.background, 'rgba(0, 0, 0, 0)', `${id}: menu background`);
    await app.menu.close();
    // A tooltip names a control once the pointer rests on it, clear of the control, in the theme's look in either appearance.
    // A reload replaces the overlays.
    const tips = await app.tooltip(), tip = tips.locator('.tooltip');
    const settingsControl = page.getByRole('button', { name: 'Settings', exact: true });
    const screen = await box(page.locator('.terminal-surface:not([hidden]) .xterm-screen'));
    const tipLooks = {};
    for (const mode of ['light', 'dark']) {
      await api('settings', { ui: { color_mode: mode } });
      await page.waitForFunction(mode => document.documentElement.dataset.appearance === mode, mode);
      await settingsControl.hover();
      await expect(tip.locator('.tooltip-text')).toHaveText('Settings');
      await expect(tip.locator('.tooltip-shortcut')).toHaveText('Ctrl+,');
      tipLooks[mode] = await tips.evaluate(() => {
        const style = getComputedStyle(document.querySelector('.tooltip')), probe = document.body.appendChild(document.createElement('div'));
        probe.style.background = 'var(--bg-menu)';
        const menu = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { radius: style.borderRadius, font: style.fontFamily, background: style.backgroundColor, menu };
      });
      assert.equal(tipLooks[mode].background, tipLooks[mode].menu, `${id}: ${mode} tooltip background`);
      await expect.poll(async () => (await tooltipView()).visible).toBe(true);
      const control = await box(settingsControl), shown = await tooltipView();
      assert.ok((shown.x >= control.right - 1 || shown.x + shown.width <= control.x + 1 || shown.y >= control.bottom - 1 || shown.y + shown.height <= control.y + 1), `${id}: the tooltip keeps clear of its control`);
      await page.mouse.move(screen.x + screen.width / 2, screen.y + screen.height / 2);
      await expect(tip).toHaveCount(0);
    }
    assert.notEqual(tipLooks.light.background, tipLooks.dark.background, `${id}: the tooltip follows the appearance`);
    assert.equal(tipLooks.dark.radius === '0px', id === 'console', `${id}: tooltip corners`);
    assert.equal(tipLooks.dark.font.includes('Mono'), id === 'console', `${id}: tooltip font`);
    await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).focus();
    await page.keyboard.press(theme.axis === 'horizontal' ? 'ArrowRight' : 'ArrowDown');
    await expect.poll(() => page.evaluate(id => { const focused = document.activeElement; return focused?.classList.contains('nav-item') && focused.dataset.id !== id; }, terminal), `${id}: arrow keys move along the list`).toBe(true);

    // The page view fills its slot, and an error notification shows where the page cannot cover it.
    const topbar = page.locator('.rail-topbar');
    const divider = id === 'rail' && await topbar.evaluate(node => getComputedStyle(node).borderBottom);
    await page.locator(`[data-kind="tab"][data-id="${tab}"]`).click();
    await expect(page.locator('.browser-toolbar')).toHaveCSS('box-shadow', 'none');
    if (id === 'rail') await expect(topbar).toHaveCSS('border-bottom', divider);
    const slot = await box(page.locator('.browser-slot'));
    await expect.poll(async () => (await pageViews()).find(view => view.url.startsWith('http:'))).toMatchObject({ x: slot.x, y: slot.y, width: slot.width, height: slot.height });
    if (id === 'tabs') {
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 500));
      await page.waitForFunction(() => innerWidth === 800 && innerHeight === 500);
      await Promise.all([0, 1, 2].map(n => api('reportError', { source: 'rig', message: `failure in tabs ${n}: ${'A long failure message. '.repeat(30)}` })));
    } else await api('reportError', { source: 'rig', message: `failure in ${id}` });
    if (theme.toasts.overlay) {
      const toasts = await overlayWith('[data-sonner-toast]');
      await expect(toasts.locator('[data-sonner-toast]').first()).toContainText(`failure in ${id}`);
      const body = await box(page.locator('.browser-body'));
      await expect.poll(async () => (await pageViews()).some(view => view.url === 'about:blank' && view.y === body.y && view.x + view.width === body.x + body.width - 16), `${id}: notifications show over the page's corner, below the toolbar`).toBe(true);
    } else {
      const toast = page.locator('[data-sonner-toast]').filter({ hasText: `failure in ${id}` });
      await expect(toast).toBeVisible();
      const bounds = await box(toast);
      assert.ok(bounds.right <= slot.x || bounds.x >= slot.x + slot.width || bounds.bottom <= slot.y || bounds.y >= slot.y + slot.height, `${id}: the notification is clear of the page`);
    }
    if (id === 'rail' && !iteration) {
      // The button that makes the sidebar thin leads its title, and stays where it is as the sidebar narrows.
      const panel = page.locator('.rail-panel'), title = panel.locator('.rail-panel-title');
      const collapse = title.getByRole('button', { name: 'Collapse Sidebar', exact: true }), expand = title.getByRole('button', { name: 'Expand Sidebar', exact: true });
      const pageView = async () => (await pageViews()).find(view => view.url.startsWith('http:'));
      const place = await box(collapse);
      assert.ok(place.x < (await box(title.locator('.connection-name'))).x, 'The sidebar button leads the title');
      await api('reportError', { source: 'rig', message: 'failure beside the wide sidebar' });
      await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'failure beside the wide sidebar' })).toBeVisible();
      const wide = await box(panel);

      // A thin sidebar shows each item by its icon, named in its title, and the view takes the width it gives up.
      await collapse.click();
      await expect(expand).toBeFocused();
      await expect(panel).toHaveClass(/\bthin\b/);
      // Beside a thin sidebar, notifications draw over the page's corner, and those on show move there with it.
      const toasts = await overlayWith('[data-sonner-toast]');
      const toast = message => toasts.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: message });
      await expect(toast('failure beside the wide sidebar')).toBeVisible();
      const thinPlace = await box(expand);
      assert.deepEqual([thinPlace.x, thinPlace.y], [place.x, place.y], 'The sidebar button stays where it was');
      const thin = await box(panel);
      assert.equal(thin.width, 56);
      const narrow = await box(page.locator('.browser-slot'));
      assert.ok(Math.abs(narrow.x - (slot.x - (wide.width - thin.width))) <= 1 && Math.abs(narrow.width - (slot.width + wide.width - thin.width)) <= 1, 'The view takes the width the sidebar gives up');
      await expect.poll(pageView).toMatchObject({ x: narrow.x, y: narrow.y, width: narrow.width, height: narrow.height });
      const terminalItem = panel.locator(`[data-kind="terminal"][data-id="${terminal}"]`), terminalLabel = await terminalItem.locator('.nav-label').textContent();
      await expect(panel.getByRole('button', { name: terminalLabel, exact: true })).toHaveCount(1);

      // Each item is named in a tooltip beside it, over the page, once the pointer rests on it; the next is named at once.
      const tabItem = panel.locator(`[data-kind="tab"][data-id="${tab}"]`), tabLabel = await tabItem.locator('.nav-label').textContent();
      await page.evaluate(() => {
        window.rigOver = [];
        addEventListener('pointerover', event => { const anchor = event.target.closest?.('[data-tooltip]'); if (anchor) window.rigOver.push({ text: anchor.dataset.tooltip, at: Date.now() }); }, true);
      });
      await tips.evaluate(() => {
        window.rigShown = [];
        new MutationObserver(() => { const text = document.querySelector('.tooltip')?.textContent; if (text && text !== window.rigShown.at(-1)?.text) window.rigShown.push({ text, at: Date.now() }); }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      /** How long a tooltip took to show after the pointer reached its control. */
      const waited = async text => await tips.evaluate(text => window.rigShown.findLast(entry => entry.text === text).at, text) - await page.evaluate(text => window.rigOver.findLast(entry => entry.text === text).at, text);
      await page.waitForTimeout(500);
      await terminalItem.hover();
      await expect(tip).toHaveText(terminalLabel);
      assert.ok(await waited(terminalLabel) >= 450, 'A tooltip waits for the pointer to rest');
      await expect.poll(async () => (await tooltipView()).visible).toBe(true);
      const item = await box(terminalItem), beside = await tooltipView();
      assert.ok(beside.x >= item.right - 1 && Math.abs(beside.y + beside.height / 2 - (item.y + item.height / 2)) <= 2, 'The tooltip shows beside the item');
      await tabItem.hover();
      await expect(tip).toHaveText(tabLabel);
      assert.ok(await waited(tabLabel) < 250, 'Moving to the next item names it at once');
      // The tab's item lies below the page's toolbar, so its tooltip lies over the page.
      await expect.poll(async () => (await tooltipView()).y).toBeGreaterThan(beside.y);
      const view = await pageView(), over = await tooltipView(), centre = { x: over.x + over.width / 2, y: over.y + over.height / 2 };
      assert.ok(over.visible && over.above === 1 && centre.x > view.x && centre.y > view.y, 'The tooltip shows over the page');
      // A press puts the tooltip away while the pointer stays.
      await page.mouse.down();
      await page.mouse.up();
      await expect(tip).toHaveCount(0);
      await page.waitForTimeout(800);
      await expect(tip).toHaveCount(0);
      // A scroll that moves an item from under the pointer puts its tooltip away.
      const scrollPanel = () => panel.locator('.rail-panel-scroll').evaluate(node => node.dispatchEvent(new Event('scroll')));
      await terminalItem.hover();
      await expect(tip).toHaveText(terminalLabel);
      await scrollPanel();
      await expect(tip).toHaveCount(0);
      await page.mouse.move(view.x + 50, view.y + 50);

      // The keyboard reaching an item names it too, through a scroll that brings it into view, and Escape puts the name away.
      await terminalItem.focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowUp');
      await expect(terminalItem).toBeFocused();
      await expect(tip).toHaveText(terminalLabel);
      await scrollPanel();
      await page.waitForTimeout(300);
      await expect(tip).toHaveText(terminalLabel);
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);

      // The tooltip takes no part in the pointer: reaching it puts it away and leaves the pointer to the page under it.
      const windowId = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readUInt32LE(0));
      const pointAt = (x, y) => execFileSync('xdotool', ['mousemove', '--window', String(windowId), String(Math.round(x)), String(Math.round(y))]);
      const inPage = script => application.evaluate(({ BrowserWindow }, script) => BrowserWindow.getAllWindows()[0].contentView.children.find(view => view.getVisible() && /^https?:/.test(view.webContents.getURL())).webContents.executeJavaScript(script), script);
      await inPage('window.rigMoves = 0; addEventListener("mousemove", () => window.rigMoves++)');
      const tabBox = await box(tabItem);
      pointAt(item.x + item.width / 2, item.y + item.height / 2);
      await expect(tip).toHaveText(terminalLabel);
      pointAt(tabBox.x + tabBox.width / 2, tabBox.y + tabBox.height / 2);
      await expect(tip).toHaveText(tabLabel);
      await expect.poll(tooltipView).toEqual(over);
      pointAt(centre.x, centre.y);
      await expect.poll(async () => (await tooltipView()).visible).toBe(false);
      pointAt(centre.x + 3, centre.y);
      await expect.poll(() => inPage('window.rigMoves')).toBeGreaterThan(0);
      await expect(tip).toHaveCount(0);
      console.log('Tooltips name controls once the pointer rests on them or the keyboard reaches them, beside a thin sidebar\'s items and over the page, and give way to the pointer.');
      for (const item of await panel.locator('.nav-item').all()) assert.ok((await box(item)).right <= thin.x + thin.width, 'Every item fits the thin sidebar');
      assert.ok((await box(page.locator('#view-title .titlebar-group'))).width > 20, 'The heading names the connection');
      await expect(page.locator('#view-title')).toContainText('Fixture');

      await api('reportError', { source: 'rig', message: 'failure beside the thin sidebar' });
      await expect(toast('failure beside the thin sidebar')).toBeVisible();
      assert.equal(await toasts.locator('.error-toaster').evaluate(node => getComputedStyle(node).clipPath), 'none');
      const body = await box(page.locator('.browser-body'));
      await expect.poll(async () => (await pageViews()).some(view => view.url === 'about:blank' && view.y === body.y && view.x + view.width === body.x + body.width - 16), 'Notifications show over the page\'s corner').toBe(true);
      const closeToast = toasts.locator('[data-sonner-toast][data-removed="false"] [data-close-button]');
      // A notification can reach the end of its six seconds and leave while it is being closed.
      while (await closeToast.count()) await closeToast.first().click({ timeout: 2000 }).catch(() => {});

      // A tooltip that keyboard focus showed goes too as the pointer reaches it, and a click there reaches the page and
      // does not bring it back.
      await inPage('window.rigClicks = 0; addEventListener("click", () => window.rigClicks++)');
      pointAt(view.x + view.width / 2, view.y + view.height - 40);
      await tabItem.focus();
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('ArrowDown');
      await expect(tabItem).toBeFocused();
      await expect(tip).toHaveText(tabLabel);
      await expect.poll(tooltipView).toEqual(over);
      pointAt(centre.x, centre.y);
      await expect.poll(async () => (await tooltipView()).visible).toBe(false);
      execFileSync('xdotool', ['click', '1']);
      await expect.poll(() => inPage('window.rigClicks')).toBe(1);
      await page.waitForTimeout(800);
      await expect(tip).toHaveCount(0);
      // The real pointer leaves the window, so that it does not contend with the rig's own pointer.
      execFileSync('xdotool', ['mousemove', '1599', '999']);

      // Renaming a browser session takes the sidebar's width until the name is done.
      await panel.locator('[data-kind="browser"]').first().click({ button: 'right' });
      await app.menu.choose('Rename');
      const sessionName = panel.getByRole('textbox', { name: 'Session Name', exact: true });
      await expect(sessionName).toBeFocused();
      await expect(panel).not.toHaveClass(/\bthin\b/);
      await sessionName.press('Escape');
      await expect(panel).toHaveClass(/\bthin\b/);

      // Its icons choose items, and it stays thin through a reload until it is expanded again.
      await terminalItem.click();
      await expect(terminalItem).toHaveAttribute('aria-current', 'page');
      await page.reload();
      await expect(page.locator('.connect')).toBeVisible();
      await chip.click();
      await expect(panel).toHaveClass(/\bthin\b/);
      await expand.click();
      await expect(collapse).toBeFocused();
      await expect(panel).not.toHaveClass(/\bthin\b/);
      await expect.poll(() => box(panel)).toEqual(wide);
      await page.locator(`[data-kind="tab"][data-id="${tab}"]`).click();
      await expect.poll(() => box(page.locator('.browser-slot'))).toEqual(slot);
      await expect.poll(pageView).toMatchObject({ x: slot.x, y: slot.y, width: slot.width, height: slot.height });
      console.log('Rail makes its sidebar thin and wide again from the sidebar itself, and keeps it thin through a reload.');
    }
    if (id === 'tabs') {
      const toasts = await overlayWith('[data-sonner-toast]');
      const dismiss = async () => {
        while (await toasts.locator('[data-sonner-toast]:not([data-removed="true"]) [data-close-button]').count()) {
          await toasts.locator('[data-sonner-toast]:not([data-removed="true"]) [data-close-button]').first().click();
        }
        await expect(toasts.locator('[data-sonner-toast]')).toHaveCount(0);
      };
      const fits = async () => {
        await expect(toasts.locator('[data-sonner-toast]')).toHaveCount(3);
        await expect.poll(() => toasts.evaluate(() => {
          const bounds = [...document.querySelectorAll('[data-sonner-toast]')].map(node => node.getBoundingClientRect()).sort((a, b) => a.top - b.top);
          return bounds.every((r, i) => r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && (!i || r.top >= bounds[i - 1].bottom));
        }), 'three notifications fit and do not overlap').toBe(true);
        await expect.poll(async () => (await pageViews()).filter(view => view.url === 'about:blank').every(view => view.x >= 0 && view.y >= 0 && view.x + view.width <= 800 && view.y + view.height <= 500)).toBe(true);
      };
      await fits();
      await dismiss();
      await openSettings(page);
      await api('reportError', { source: 'rig', message: 'failure during Settings' });
      await api('reportError', { source: 'rig', message: 'failure during Settings' });
      await page.waitForTimeout(6500);
      await closeSettings(page);
      await expect(toasts.locator('[data-sonner-toast]')).toContainText('failure during Settings');
      await expect(toasts.locator('[data-sonner-toast]')).toContainText('×2');
      await dismiss();
      await overflow(page.locator('.tabs-strip'), page.locator('.tabs-strip'), page.locator('.tabs-lane > .connection-add'));
      // The tier's hidden heading names a connection's page without a status of its own; the connection's pill shows it.
      await page.getByRole('button', { name: 'Connection Details', exact: true }).first().click();
      await expect(page.locator('.tabs-context h1#view-title')).toContainText('Fixture');
      await expect(page.locator('.tabs-context [role="img"]')).toHaveCount(0);
      await page.locator(`[data-kind="tab"][data-id="${tab}"]`).click();
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1250, 820));
      await page.waitForFunction(() => innerWidth === 1250 && innerHeight === 820);
      console.log('Notifications fit at 800×500 and survive Settings for longer than their timeout.');
    }
    if (id === 'console') {
      const checkPageAlignment = async () => {
        const disconnect = await box(page.locator('.console-windows .connection-disconnect'));
        for (const name of ['Remote Sessions', 'Transfers', 'System Monitor', 'Connection Details']) {
          const button = await box(page.getByRole('button', { name, exact: true }));
          assert.deepEqual([button.y, button.height], [disconnect.y, disconnect.height], `${name} lines up with Disconnect`);
        }
      };
      // A wide window shows New Connection and, wider still, the connection's tools as words in place of their icons.
      await chip.click();
      await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1450, 820));
      await page.waitForFunction(() => innerWidth === 1450);
      await checkPageAlignment();
      for (const [name, word] of [['New Connection', 'New Connection'], ['Add Fixture', 'Add'], ['Disconnect Fixture', 'Disconnect']]) {
        const control = page.getByRole('button', { name, exact: true });
        await expect(control.getByText(word, { exact: true })).toBeVisible();
        await settingsControl.hover();
        await expect(tip.locator('.tooltip-text')).toHaveText('Settings');
        await control.hover();
        if (name === 'New Connection') await expect(tip).toHaveText('Ctrl+Shift+N');
        else await expect(tip).toHaveCount(0);
        assert.ok((await box(control)).width > 28, `Console's ${name} is wider than an icon`);
      }
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1250, 820));
      await page.waitForFunction(() => innerWidth === 1250 && innerHeight === 820);
      await checkPageAlignment();
      await page.getByRole('button', { name: 'Add Fixture', exact: true }).hover();
      await expect(tip).toHaveText('Add');
      // Below 1400px the windows line keeps its commands as icons, however far the window widens to fit the windows.
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 820));
      await page.waitForFunction(() => innerWidth === 1000);
      await overflow(page.locator('.console-windows .console-strip'), page.locator('.console-windows .console-scroll'), page.locator('.console-windows .connection-add'));
      await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
      // A dialog keeps clear of the lines below the view: the windows line and the status line, or at home the status line.
      for (const place of ['connection', 'home']) {
        if (place === 'home') await home.click();
        const dialog = await openSettings(page);
        const below = await page.evaluate(() => innerHeight - document.querySelector('.main').getBoundingClientRect().bottom);
        assert.equal(await dialog.evaluate(node => parseFloat(getComputedStyle(node).bottom)), below, `Console dialogs clear the lines below the view from ${place}`);
        await closeSettings(page);
      }
      await chip.click();
      await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 500));
      await page.waitForFunction(() => innerWidth === 800 && innerHeight === 500);
      const close = (await openSettings(page)).getByRole('button', { name: 'Close', exact: true });
      await expect(close).toBeVisible();
      const bounds = await box(close);
      assert.ok(bounds.y >= 0 && bounds.bottom <= await close.page().evaluate(() => innerHeight), 'Console Settings Close fits a 500px window');
      await close.click();
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1250, 820));
      await page.waitForFunction(() => innerWidth === 1250 && innerHeight === 820);
    }
    if (id !== 'console') {
      await page.reload();
      await page.waitForFunction(id => document.documentElement.dataset.theme === id, id);
      await page.waitForFunction(() => window.rigPaintedThemes.length > 2);
      assert.deepEqual(await page.evaluate(() => [...new Set(window.rigPaintedThemes)]), [id], `${id}: reload paints only the configured theme`);
      await showTerminal();
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const owner of application.windows()) {
      const oldDismiss = owner.locator('[data-sonner-toast][data-removed="false"] [data-close-button]');
      while (await oldDismiss.count()) await oldDismiss.first().click();
      await expect(owner.locator('[data-sonner-toast]')).toHaveCount(0);
    }
    for (const action of ['click', 'Enter', 'Space', 'dismiss', 'swipe']) {
      const message = `Open error history: ${id} ${iteration} ${action}`;
      await api('reportError', { source: 'rig', message });
      const owner = theme.toasts.overlay ? await overlayWith('[data-sonner-toast]') : page;
      const notification = owner.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: message });
      await expect(notification).toBeVisible();
      if (action === 'dismiss' || action === 'swipe') {
        if (action === 'dismiss') await notification.getByRole('button', { name: 'Dismiss', exact: true }).click();
        else {
          // Measure the toast at rest: once the toast dismissed before it has gone and its own entry has finished.
          await expect(owner.locator('[data-sonner-toast][data-removed="true"]')).toHaveCount(0);
          await notification.hover();
          await expect.poll(() => notification.evaluate(node => node.getAnimations().length)).toBe(0);
          const bounds = await notification.boundingBox();
          const x = bounds.x + bounds.width - 5, y = bounds.y + bounds.height / 2;
          await owner.mouse.move(x, y);
          await owner.mouse.down();
          await owner.mouse.move(x + (theme.toasts.overlay ? 100 : -100), y, { steps: 8 });
          await owner.mouse.up();
        }
        await expect(notification).toHaveCount(0);
        await expect((await app.modal()).locator('#errors-dialog')).toBeHidden();
      } else {
        if (action === 'click') await notification.locator('[data-description]').click();
        else await notification.locator('.error-toast-title').press(action);
        const panel = (await app.modal()).locator('#errors-dialog');
        await expect(panel).toBeVisible();
        await expect(panel.locator('.error-history')).toContainText(message);
        await panel.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(panel).toBeHidden();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
    }
    console.log(`${theme.name} lays the window out with every command on show, runs its lists ${theme.axis === 'horizontal' ? 'across' : 'down'}, fits the page view and places notifications clear of it.`);
  }
  assert.deepEqual(errors, []);
});
