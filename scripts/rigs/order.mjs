import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withDirectory, startSshd, sshProfile, launch, writeConfig } from './lib/harness.mjs';

await withDirectory('order', async (directory, cleanup) => {
  // Keep locally installed applications out of the connection menus.
  const sshd = await startSshd(directory, { config: `SetEnv HOME=${directory} PATH=/usr/bin:/bin` });
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { one: { ...sshProfile(sshd), name: 'One' }, two: { ...sshProfile(sshd), name: 'Two' } }, { remote_sessions: false });
  const app = await launch(directory, config);
  cleanup(app.close);
  const { page, api, waitState, errors } = app;
  const menu = async (open, labels) => {
    await open();
    await expect.poll(() => app.menu.labels()).toEqual(labels);
  };
  const choose = label => app.menu.choose(label);
  const rightClick = locator => () => locator.click({ button: 'right' });
  const shiftF10 = locator => async () => { await locator.focus(); await page.keyboard.press('Shift+F10'); };
  /** Drops a unit on the top edge of another, which places it before that unit. */
  const drag = (from, to) => from.dragTo(to, { targetPosition: { x: 10, y: 2 } });
  const savedOrder = () => page.evaluate(() => sessionStorage.getItem('navigation-order'));

  const group = id => page.locator(`#app .connection-chip[data-id="${id}"]`);
  const titles = id => group(id).locator('.connection-titles');
  const item = key => page.locator(`.connection-items > [data-order-key="${key}"] .nav-item`).first();
  const tab = id => page.locator(`.tab-items > [data-order-key="${id}"] .nav-item`);
  const connectionOrder = () => page.locator('.connection-chip').evaluateAll(nodes => nodes.map(node => node.dataset.id));
  const itemOrder = () => page.locator('.rail-panel .connection-items > li').evaluateAll(nodes => nodes.map(node => node.dataset.orderKey));
  const tabOrder = session => page.locator(`[data-order-key="session:${session}"] .tab-items > li`).evaluateAll(nodes => nodes.map(node => node.dataset.orderKey));

  const one = await api('connect', { profileId: 'one' });
  const two = await api('connect', { profileId: 'two' });
  await waitState(s => s.terminals.length === 2 && s.terminals.every(t => t.status === 'connected'), 'both connections');
  await expect.poll(connectionOrder).toEqual([one, two]);
  await titles(two).click();
  const preview = page.locator('.drag-preview'), marker = page.locator('.drop-marker');
  const target = await titles(one).boundingBox();
  // A press that shifts within the button selects the connection unless Escape cancels the pickup.
  for (const cancel of [true, false]) {
    await page.mouse.move(target.x + 10, target.y + 12);
    await page.mouse.down();
    await page.mouse.move(target.x + 14, target.y + 12);
    await expect(preview).toBeVisible();
    await expect(titles(one)).toHaveCSS('cursor', 'grabbing');
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(titles(cancel ? two : one)).toHaveAttribute('aria-current', 'true');
    await expect(preview).toHaveCount(0);
  }
  // A single pointer move sets the line. Escape cancels it, and releasing there moves the connection without opening it.
  for (const cancel of [true, false]) {
    const badge = await titles(two).boundingBox();
    await titles(two).hover({ position: { x: 10, y: 12 } });
    await page.mouse.down();
    await page.mouse.move(target.x + 10, target.y + 2);
    if (cancel) {
      assert.ok((await marker.boundingBox()).y < target.y);
      await expect(group(two)).toHaveCSS('cursor', 'grabbing');
      await expect(group(two)).toHaveCSS('opacity', '0.25');
      assert.deepEqual(await titles(two).boundingBox(), badge);
      await expect(preview).toHaveText('Two');
      await expect(preview.locator('.identicon')).toBeVisible();
      await expect(preview.locator('.status-dot')).toBeVisible();
      assert.deepEqual(await preview.locator('.connection-titles').boundingBox(), { ...badge, x: target.x, y: target.y - 10 });
      await expect(preview).toHaveCSS('pointer-events', 'none');
      await page.keyboard.press('Escape');
    }
    await page.mouse.up();
    await expect(page.locator('.dragging, .drag-layer')).toHaveCount(0);
    if (cancel) assert.deepEqual(await connectionOrder(), [one, two]);
    await expect(titles(one)).toHaveAttribute('aria-current', 'true');
  }
  await expect.poll(connectionOrder).toEqual([two, one]);
  /** A connected connection's menu, around its Move commands as they are labelled. */
  const connectionMenu = (...moves) => ['New Terminal', 'New Files', 'New Browser', 'New VNC…', '-', 'Visual Studio Code', '-', 'Connection Details', '-', ...moves, '-', 'Disconnect', 'Remove (disabled)'];
  await menu(rightClick(titles(one)), connectionMenu('Move Up', 'Move Down (disabled)'));
  await choose('Move Up');
  await expect.poll(connectionOrder).toEqual([one, two]);
  // A menu a key opens takes the keyboard with no item highlighted, and the keys move past disabled items.
  const popup = await app.popup();
  const focusedItem = () => popup.evaluate(() => { const focused = document.activeElement; return focused?.matches('[role^="menuitem"]') ? focused.querySelector('.menu-label').textContent : focused?.getAttribute('role'); });
  await menu(shiftF10(titles(one)), connectionMenu('Move Up (disabled)', 'Move Down'));
  await expect.poll(focusedItem).toBe('menu');
  await popup.keyboard.press('End');
  assert.equal(await focusedItem(), 'Disconnect');
  await popup.keyboard.press('ArrowUp');
  assert.equal(await focusedItem(), 'Move Down');
  await popup.keyboard.press('ArrowUp');
  assert.equal(await focusedItem(), 'Connection Details');
  await popup.keyboard.press('ArrowDown');
  await popup.keyboard.press('Enter');
  await expect.poll(connectionOrder).toEqual([two, one]);
  await expect.poll(app.menu.open).toBe(false);
  console.log('Connections reorder by dragging and from the Move Up and Move Down menu, by right click or Shift+F10, with moves past either end disabled.');

  await titles(one).click();
  const add = page.locator('.rail-panel .connection-add');
  const addItems = ['Terminal', 'Files', 'Browser', 'VNC…', '-', 'Visual Studio Code'];
  await menu(() => add.click(), addItems);
  assert.deepEqual(await app.menu.icons(), { Terminal: 'terminal', Files: 'folder', Browser: 'window', 'VNC…': 'display', 'Visual Studio Code': 'code' });
  await expect(add).toHaveAttribute('aria-expanded', 'true');
  assert.equal(await focusedItem(), 'menu');
  // A press on the button that opened the menu closes it.
  await add.click();
  await expect.poll(app.menu.open).toBe(false);
  await expect(add).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(300);
  assert.equal(await app.menu.open(), false);
  // From the keyboard: the arrows wrap, Home and End go to the ends, a letter goes to the next item starting with it,
  // Escape closes the menu and returns focus to its button, and Enter chooses.
  await add.focus();
  await page.keyboard.press('Enter');
  await expect.poll(focusedItem).toBe('menu');
  for (const [key, expected] of [['ArrowDown', 'Terminal'], ['ArrowDown', 'Files'], ['ArrowDown', 'Browser'], ['ArrowDown', 'VNC…'], ['ArrowDown', 'Visual Studio Code'], ['ArrowDown', 'Terminal'], ['ArrowUp', 'Visual Studio Code'], ['Home', 'Terminal'], ['v', 'VNC…'], ['v', 'Visual Studio Code'], ['b', 'Browser']]) {
    await popup.keyboard.press(key);
    assert.equal(await focusedItem(), expected, key);
  }
  await popup.keyboard.press('Escape');
  await expect.poll(app.menu.open).toBe(false);
  await expect(add).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(focusedItem).toBe('menu');
  await popup.keyboard.press('Enter');
  assert.equal(await app.menu.open(), true);
  await popup.keyboard.press('Home');
  await popup.keyboard.press('Enter');
  await waitState(s => s.terminals.filter(t => t.connectionId === one).length === 2, 'second terminal');
  await menu(() => add.click(), addItems);
  await choose('Browser');
  const state = await waitState(s => s.workspaces[0]?.tabs.length === 1, 'browser session');
  const [t1, t2] = state.terminals.filter(t => t.connectionId === one).map(t => `terminal:${t.id}`);
  const sessionId = state.workspaces[0].id, session = `session:${sessionId}`;
  await expect.poll(() => itemOrder(one)).toEqual([t1, t2, session]);
  await drag(item(session), item(t1));
  await expect.poll(() => itemOrder(one)).toEqual([session, t1, t2]);
  /** A browser session's menu, around its Move commands as they are labelled. */
  const sessionMenu = (...moves) => ['New Tab', 'Rename', '-', ...moves, '-', 'Close'];
  // Tab closes a menu, returning focus to where it opened.
  await menu(shiftF10(item(session)), sessionMenu('Move Up (disabled)', 'Move Down'));
  await popup.keyboard.press('Tab');
  await expect.poll(app.menu.open).toBe(false);
  await expect(item(session)).toBeFocused();
  await menu(shiftF10(item(session)), sessionMenu('Move Up (disabled)', 'Move Down'));
  await choose('Move Down');
  await expect.poll(() => itemOrder(one)).toEqual([t1, session, t2]);
  await menu(rightClick(item(t1)), ['Pop Out', '-', 'Move Up (disabled)', 'Move Down', '-', 'Close', 'Close Other Terminals']);
  await choose('Move Down');
  await expect.poll(() => itemOrder(one)).toEqual([session, t1, t2]);
  console.log('Terminals and a browser session reorder within their connection by dragging and from the menu.');
  console.log('Menus open with focus on themselves and no item highlighted, the keys move among enabled items, Escape and Tab return focus, and the Add menu has icons.');

  await api('browser', sessionId, 'new');
  await api('browser', sessionId, 'new');
  const [a, b, c] = (await waitState(s => s.workspaces[0].tabs.length === 3, 'three tabs')).workspaces[0].tabs.map(t => t.id);
  await expect.poll(() => tabOrder(sessionId)).toEqual([a, b, c]);
  await drag(tab(c), tab(a));
  await expect.poll(() => tabOrder(sessionId)).toEqual([c, a, b]);
  const external = (await app.state()).capabilities.externalBrowser ? ['Open in External Browser (disabled)'] : [];
  await menu(rightClick(tab(c)), ['Reload (disabled)', 'Duplicate Tab (disabled)', 'Copy Address (disabled)', ...external, '-', 'Mute Tab', '-', 'Reopen Closed Tab (disabled)', '-', 'Pop Out', '-', 'Move Up (disabled)', 'Move Down', '-', 'Close Tab', 'Close Other Tabs', 'Close Tabs Below']);
  await choose('Move Down');
  await expect.poll(() => tabOrder(sessionId)).toEqual([a, c, b]);
  const before = await savedOrder();
  await drag(tab(b), item(t2));
  await page.waitForTimeout(200);
  assert.equal(await savedOrder(), before);
  await menu(rightClick(item(session)), sessionMenu('Move Up (disabled)', 'Move Down'));
  await choose('Move Down');
  await expect.poll(() => itemOrder(one)).toEqual([t1, session, t2]);
  console.log('Tabs reorder within a multi-tab browser session, a tab dragged straight onto another scope stays put, and the session heading moves the whole session.');

  await api('newBrowser', two);
  await waitState(s => s.workspaces.some(w => w.connectionId === two && w.tabs.length === 1), 'browser session on the first connection');
  await titles(two).click();
  await page.locator('.rail-panel').getByRole('button', { name: 'Close Browser', exact: true }).focus();
  await page.keyboard.press('Enter');
  await waitState(s => !s.workspaces.some(w => w.connectionId === two), 'browser session closed');
  await expect(page.locator('.rail-panel .nav-item[data-kind="transfers"]')).toBeFocused();
  console.log('Closing a session row moves focus to the next navigation item.');

  const input = page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea');
  for (const close of [
    () => page.locator('.row.current .row-close').click(),
    async row => { await rightClick(row)(); await choose('Close'); },
    row => row.press('Control+Shift+w'),
    async row => { await titles(two).focus(); await row.click({ button: 'middle' }); },
  ]) {
    const extra = item(`terminal:${await api('newTerminal', two)}`);
    await extra.click();
    await expect(extra).toHaveAttribute('aria-current', 'page');
    await expect(input).toBeFocused();
    await close(extra);
    await expect(extra).toHaveCount(0);
    await expect(input).toBeFocused();
  }
  await app.recordOutput();
  await page.keyboard.type('echo FOCUS_$((6*7))');
  await page.keyboard.press('Enter');
  const remaining = (await app.state()).terminals.find(t => t.connectionId === two);
  await expect.poll(() => app.output(remaining.id)).toContain('FOCUS_42');

  const kept = async () => {
    await titles(one).click();
    await expect.poll(connectionOrder).toEqual([two, one]);
    await expect.poll(() => itemOrder(one)).toEqual([t1, session, t2]);
    await expect.poll(() => tabOrder(sessionId)).toEqual([a, c, b]);
  };
  await page.reload();
  await page.waitForFunction(() => window.bartizan);
  await kept();
  // A connection's menu closes as the connection disconnects, since its commands change.
  await menu(rightClick(titles(one)), connectionMenu('Move Up', 'Move Down (disabled)'));
  await api('disconnect', one);
  await expect.poll(app.menu.open).toBe(false);
  await waitState(s => s.connections.find(connection => connection.id === one).status === 'closed', 'disconnected');
  await kept();
  // Reconnecting from the rail while another connection is in view shows what the connection last showed.
  await titles(two).click();
  await rightClick(titles(one))();
  await choose('Reconnect');
  await expect(titles(one)).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('.rail-panel .nav-item[aria-current="page"]')).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Nothing Open', exact: true })).toBeHidden();
  await waitState(s => s.connections.find(connection => connection.id === one).status === 'connected', 'reconnected');
  await kept();
  console.log('The chosen order survives a page reload, a disconnect and a reconnect.');

  /** Marks the bottom edge of a row, then moves to `position` on `target`. */
  const dragPast = async (from, over, target, position) => {
    const edge = { x: 10, y: (await over.boundingBox()).height - 2 };
    await from.hover({ position: { x: 10, y: 5 } });
    await page.mouse.down();
    await over.hover({ position: edge });
    await expect(marker).toBeVisible();
    const positionBefore = await marker.boundingBox();
    await target.hover({ position, force: true });
    assert.deepEqual(await marker.boundingBox(), positionBefore);
  };
  const scroll = page.locator('#app .rail-panel-scroll');
  const { height } = await scroll.boundingBox();
  const sessionBox = await page.locator('.connection-items > .session').boundingBox();
  await dragPast(item(session), item(t2), scroll, { x: 20, y: height - 10 });
  await expect(preview.locator('.tab-items > li')).toHaveCount(3);
  const box = await preview.boundingBox();
  assert.equal(box.width, sessionBox.width);
  assert.equal(box.height, sessionBox.height);
  await page.mouse.up();
  await expect(marker).toHaveCount(0);
  await expect.poll(() => itemOrder(one)).toEqual([t1, t2, session]);
  // The marked move remains accepted even when the platform would otherwise prefer a copy.
  await page.keyboard.down('Control');
  await dragPast(item(t1), item(t2), page.locator('.rail-topbar'), { x: 100, y: 20 });
  await page.mouse.up();
  await expect(marker).toHaveCount(0);
  await page.keyboard.up('Control');
  await expect.poll(() => itemOrder(one)).toEqual([t2, t1, session]);
  // New terminals and tabs join the end of their lists.
  const t3 = `terminal:${await api('newTerminal', one)}`;
  await expect.poll(() => itemOrder(one)).toEqual([t2, t1, session, t3]);
  await api('browser', sessionId, 'new');
  const d = (await waitState(s => s.workspaces[0].tabs.length === 4, 'fourth tab')).workspaces[0].tabs[3].id;
  await expect.poll(() => tabOrder(sessionId)).toEqual([a, c, b, d]);
  // In a connection never reordered, a terminal opened after a browser session still joins the end.
  await titles(two).click();
  const [onTwo] = (await app.state()).terminals.filter(t => t.connectionId === two).map(t => `terminal:${t.id}`);
  const twoSession = `session:${await api('newBrowserTab', two)}`;
  const twoTerminal = `terminal:${await api('newTerminal', two)}`;
  await expect.poll(() => itemOrder(two)).toEqual([onTwo, twoSession, twoTerminal]);
  console.log('Dropping past the rows, in the empty panel or elsewhere in the window, uses the marked place.');

  // A middle click closes a terminal or a tab without showing it, and leaves a browser session's heading alone.
  await titles(one).click();
  await item(t1).click();
  await item(t3).click({ button: 'middle' });
  await waitState(s => !s.terminals.some(t => `terminal:${t.id}` === t3), 'a middle click closes a terminal');
  await tab(d).click({ button: 'middle' });
  await waitState(s => s.workspaces[0].tabs.length === 3, 'a middle click closes a tab');
  await item(session).click({ button: 'middle' });
  await page.waitForTimeout(300);
  assert.equal((await app.state()).workspaces[0].tabs.length, 3, 'a middle click leaves a browser session open');
  await expect(item(t1)).toHaveAttribute('aria-current', 'page');
  // Close Other Terminals keeps the one it was chosen on and the connection's other items.
  await menu(rightClick(item(t1)), ['Pop Out', '-', 'Move Up', 'Move Down', '-', 'Close', 'Close Other Terminals']);
  await choose('Close Other Terminals');
  await waitState(s => s.terminals.filter(t => t.connectionId === one).map(t => `terminal:${t.id}`).join() === t1 && s.workspaces[0].tabs.length === 3, 'other terminals closed');
  console.log('A middle click closes a terminal or tab but not a browser session, and Close Other Terminals keeps the rest.');

  // Disconnecting a connection with open items asks first, from its button and from its menu, with Cancel to hand.
  const dialogs = await app.modal(), dialog = dialogs.locator('#disconnect-dialog');
  await page.locator('.rail-panel .connection-disconnect').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading')).toHaveText('Disconnect from One?');
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await expect(dialog.getByRole('button')).toHaveText(['Cancel', 'Disconnect']);
  await dialogs.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await rightClick(titles(one))();
  await choose('Disconnect');
  await expect(dialog).toBeVisible();
  await dialogs.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  assert.equal((await app.state()).connections.find(connection => connection.id === one).status, 'connected');
  await rightClick(titles(one))();
  await choose('Disconnect');
  // Refresh the overlay bounds after close() but before the dialog's close event.
  await dialogs.evaluate(() => {
    window.addEventListener('click', () => {
      window.opener.dispatchEvent(new Event('resize'));
      window.heldUntilClose = window.opener.document.getElementById('app').inert;
    }, { once: true });
  });
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  assert.equal(await dialogs.evaluate(() => window.heldUntilClose), true, 'the modal overlay keeps input until the close event');
  await waitState(s => s.connections.find(connection => connection.id === one).status === 'closed', 'disconnected after confirming');
  // The question goes once the connection it asks about disconnects some other way.
  await titles(two).click();
  await page.locator('.rail-panel .connection-disconnect').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading')).toHaveText('Disconnect from Two?');
  await api('disconnect', two);
  await expect(dialog).toBeHidden();
  // Hold the fixture's SSH listener so the reconnect remains pending until Cancel.
  process.kill(sshd.pid, 'SIGSTOP');
  try {
    await api('reconnect', two);
    await expect(group(two)).toHaveAttribute('data-status', 'connecting');
    await api('settings', { ui: { theme: 'tabs' } });
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    const dot = page.locator('.home-state [data-status="connecting"]');
    await expect(dot).toBeVisible();
    const bounds = await dot.boundingBox();
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await expect(titles(two)).toHaveAttribute('aria-current', 'true');
    await api('settings', { ui: { theme: 'rail' } });
    await page.locator('.rail-panel .connection-disconnect').click();
    await expect(group(two)).toHaveAttribute('data-status', 'closed');
    await expect(dialog).toBeHidden();
  } finally {
    process.kill(sshd.pid, 'SIGCONT');
  }
  console.log('Disconnecting a connection with open items asks first from its button and its menu; Cancel, Enter on Cancel and Escape keep it.');
  assert.deepEqual(errors, []);
});
