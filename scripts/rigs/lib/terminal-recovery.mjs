import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { createServer } from 'node:net';
import { expect } from '@playwright/test';
import { freePort, waitFor } from './harness.mjs';

/**
 * Points the `recovery` profile of a configuration file at a port of `sshd`'s host, keeping what else the file holds. The
 * profile draws through the DOM renderer, whose cursor the check can see.
 */
async function writeProfile(config, sshd, port) {
  const document = parseDocument(await readFile(config, 'utf8'));
  document.setIn(['profiles', 'recovery'], {
    host: sshd.host, port, auth: { method: 'key', identity_files: [sshd.identity] }, host_keys: { policy: 'accept-new' }, terminal: { webgl: false },
  });
  await writeFile(config, document.toString());
}

/** Ends every connection an sshd serves by stopping the processes it started for them. */
function dropConnections(sshd) {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1] === String(sshd.pid)) process.kill(Number(entry));
    } catch { /* The process has already gone. */ }
  }
}

/** A port that accepts connections and never answers, so an SSH connection to it stays connecting. */
async function silentPort() {
  const sockets = new Set();
  const server = createServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}

/**
 * Checks what a terminal shows while it or its connection is not connected, and how it reconnects, in every theme, with
 * a `recovery` profile added to the configuration file `config`, which the page's backend reads. `state()` returns the
 * latest state the page received, `resize(width, height)` sizes the page, and `sizes` lists the sizes the header must
 * fit, the first of them the size to return to. Dropping the connection ends every connection `sshd` serves. With
 * `holdReply`, for a page whose API object can be wrapped, a reconnect's reply is held while Home is chosen, which stays
 * chosen once the reply arrives.
 */
export async function checkTerminalRecovery({ page, api, state, config, sshd, resize, sizes, holdReply = false }) {
  const point = async port => { await writeProfile(config, sshd, port); await api('reloadConfig'); };
  const waitState = (predicate, message) => waitFor(async () => { const current = await state(); return predicate(current) && current; }, message);
  const label = page.locator('.terminal-status-label');
  const retry = page.locator('.connection-reconnect:visible, .titlebar-actions [aria-label="Reconnect"]:visible, .terminal-status button:visible');
  const fullscreen = async () => {
    await page.getByRole('button', { name: 'Toggle Fullscreen' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', 'content');
  };
  const windowed = () => expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
  const viewport = () => page.locator('.terminal-host').boundingBox();
  const textarea = page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea');
  const rows = page.locator('.terminal-surface:not([hidden]) .xterm-rows');
  const cursor = rows.locator('.xterm-cursor');
  const color = value => page.evaluate(value => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = value;
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  }, value);
  const row = id => page.locator(`.nav-item[data-kind="terminal"][data-id="${id}"]`);
  const shown = async text => {
    await expect(label).toHaveText(text);
    await expect(label).toBeInViewport({ ratio: 1 });
    await expect(label).toHaveCSS('color', await color('var(--text-muted)'));
  };

  await point(await freePort());
  const connection = await api('connect', { profileId: 'recovery' });
  const first = (await waitState(s => s.connections.find(c => c.id === connection)?.status === 'closed' && s.terminals.some(t => t.connectionId === connection), 'a refused connection'))
    .terminals.find(t => t.connectionId === connection).id;
  await page.locator(`.connection-chip[data-id="${connection}"] .connection-titles`).click();
  await row(first).click();
  await page.locator('.terminal-surface:not([hidden])').click();
  await expect(textarea).toBeFocused();
  const chipDot = page.locator(`.connection-chip[data-id="${connection}"] .status-dot`);
  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await shown('Connection failed');
    await expect(retry).toHaveCount(1);
    await expect(retry).toBeInViewport({ ratio: 1 });
    await expect(textarea).toBeFocused();
    await expect(chipDot).toHaveAttribute('aria-label', /^Connection failed · exit \d+$/);
    await expect(chipDot).toHaveCSS('background-color', await color('var(--danger)'));
    await expect(page.locator('.connection-alert, .titlebar-marker:visible')).toHaveCount(0);
    await expect(page.locator('.error-count')).toHaveCSS('background-color', await color('var(--danger)'));
    for (const [width, height] of sizes) {
      await resize(width, height);
      await expect(retry).toBeInViewport({ ratio: 1 });
      await expect(label).toBeInViewport({ ratio: 1 });
      await expect.poll(() => label.evaluate(node => {
        const box = node.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node;
      })).toBe(true);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `The header fits ${width}px`);
      assert.ok(await label.evaluate(node => node.scrollWidth <= node.clientWidth), `The status fits ${width}px`);
      assert.ok((await page.locator('.terminal-host').boundingBox()).height >= height / 2, `The terminal keeps most of ${height}px`);
    }
    await resize(...sizes[0]);
    if (theme === 'rail') {
      const commands = page.locator('.rail-panel .connection-tools');
      assert.equal(await commands.evaluate(node => getComputedStyle(node, '::before').width), '1px');
      await page.getByRole('button', { name: 'Collapse Sidebar' }).click();
      await expect(retry).toHaveCount(1);
      await expect(retry).toHaveAttribute('aria-label', 'Reconnect');
      await page.getByRole('button', { name: 'Expand Sidebar' }).click();
      await textarea.focus();
    }
  }
  await expect(cursor).toHaveCount(0);
  await page.locator('.nav-item[data-kind="details"]').click();
  await expect(page.locator('.details-status')).toHaveText(/^Connection failed · exit \d+$/);
  await expect(page.locator('.details-status .status-dot')).toHaveCSS('background-color', await color('var(--danger)'));
  await row(first).click();

  const bounds = await viewport();
  // Retrying from the keyboard reconnects the same connection and terminal; the action is gone while it connects.
  const silent = await silentPort();
  try {
    await point(silent.port);
    await retry.focus();
    await page.keyboard.press('Enter');
    await shown('Connecting…');
    await expect(label).toHaveAttribute('aria-live', 'polite');
    await expect(retry).toHaveCount(0);
    await expect(textarea).toBeFocused();
    await expect(chipDot).toHaveAttribute('aria-label', 'Connecting…');
    assert.deepEqual(await viewport(), bounds);
    await api('disconnect', connection);
  } finally { silent.close(); }
  await shown('Disconnected');
  await expect(chipDot).toHaveAttribute('aria-label', 'Disconnected');
  assert.deepEqual(await viewport(), bounds);
  await point(holdReply ? await freePort() : sshd.port);
  if (holdReply) await page.evaluate(() => {
    const send = window.bartizan.reconnect;
    window.bartizan.reconnect = async (...values) => {
      window.bartizan.reconnect = send;
      const result = await send(...values);
      await new Promise(resolve => { window.rigDeliverReconnect = resolve; });
      return result;
    };
  });
  await retry.click();
  if (holdReply) {
    await page.waitForFunction(() => typeof window.rigDeliverReconnect === 'function');
    await waitState(s => s.connections.find(c => c.id === connection)?.failure, 'the retry to be refused before its reply');
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(page.locator('.home-view')).toBeVisible();
    await page.evaluate(() => new Promise(resolve => {
      window.rigDeliverReconnect();
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    await expect(page.locator('.home-view')).toBeVisible();
    await page.locator(`.connection-chip[data-id="${connection}"] .connection-titles`).click();
    await row(first).click();
    await shown('Connection failed');
    await expect(retry).toBeEnabled();
    await point(sshd.port);
    await retry.click();
  }
  let current = await waitState(s => s.terminals.find(t => t.id === first)?.status === 'connected', 'the terminal to reconnect');
  assert.equal(current.connections.filter(c => c.id === connection).length, 1);
  assert.equal(current.terminals.filter(t => t.connectionId === connection).length, 1);
  await expect(label).toHaveText('');
  await expect(textarea).toBeFocused();
  assert.deepEqual(await viewport(), bounds);
  await expect(rows).toContainText('Connection refused');
  await api('input', first, "printf 'RECOVERY_%s\\n' LIVE\n");
  await expect(rows).toContainText('RECOVERY_LIVE');
  await expect(cursor).toHaveCount(1);
  // The live region stays exposed to assistive technology while the terminal is connected.
  await expect(label).toHaveAttribute('role', 'status');
  assert.equal(await label.evaluate(node => node.checkVisibility()), true);

  // A shell that ends on a live connection restarts alone.
  const exited = await api('newTerminal', connection);
  await waitState(s => s.terminals.find(t => t.id === exited)?.status === 'connected', 'a second terminal');
  await row(exited).click();
  await api('input', exited, 'exit 0\n');
  await waitState(s => s.terminals.find(t => t.id === exited)?.status === 'closed', 'the second terminal to exit');
  await shown('Terminal closed');
  await expect(label).toHaveAttribute('aria-live', 'polite');
  await expect(row(exited).locator('.nav-meta')).toHaveText('Closed');
  assert.deepEqual(await viewport(), bounds);
  await retry.press('Enter');
  await waitState(s => s.terminals.find(t => t.id === exited)?.status === 'connected', 'the second terminal to restart');
  await expect(label).toHaveText('');
  await expect(textarea).toBeFocused();
  await fullscreen();
  await api('input', exited, 'exit 0\n');
  await waitState(s => s.terminals.find(t => t.id === exited)?.status === 'closed', 'the second terminal to exit again');
  await windowed();

  // Another terminal coming into view is not announced; a later change of the same terminal is.
  await row(first).click();
  await expect(label).toHaveText('');
  await row(exited).click();
  await expect(label).toHaveText('Terminal closed');
  await expect(label).toHaveAttribute('aria-live', 'off');
  await api('settings', { theme: 'rail' });
  await expect(label).toHaveText('Terminal closed');
  await expect(retry).toHaveCount(1);
  const connectedGap = await page.evaluate(() => document.querySelector('.connection-disconnect').getBoundingClientRect().left -
    document.querySelector('.connection-add').getBoundingClientRect().right);

  // A dropped connection fails. A program cut off in the alternate screen with mouse reporting on leaves its terminal on
  // the normal screen, where the scrollback is, with the mouse free to select.
  await row(first).click();
  const xterm = page.locator('.terminal-surface:not([hidden]) .xterm');
  await api('input', first, "printf '\\033[?1049h\\033[?1000hALT_%s' SCREEN; sleep 600\n");
  await expect(rows).toContainText('ALT_SCREEN');
  await expect(xterm).toContainClass('enable-mouse-events');
  await row(exited).click();
  await fullscreen();
  dropConnections(sshd);
  current = await waitState(s => s.connections.find(c => c.id === connection)?.status === 'closed', 'the connection to drop');
  assert.ok(current.connections.find(c => c.id === connection).failure);
  await windowed();
  await shown('Connection lost');
  const closedGap = await page.evaluate(() => document.querySelector('.connection-remove').getBoundingClientRect().left -
    document.querySelector('.connection-reconnect').getBoundingClientRect().right);
  assert.equal(closedGap, connectedGap);
  await expect(chipDot).toHaveAttribute('aria-label', /^Connection lost · exit \d+$/);
  await row(first).click();
  await shown('Connection lost');
  await expect(rows).not.toContainText('ALT_SCREEN');
  await expect(rows).toContainText('RECOVERY_LIVE');
  await expect(xterm).not.toContainClass('enable-mouse-events');
  await expect(cursor).toHaveCount(0);
  const outputRow = rows.locator(':scope > div').filter({ hasText: 'RECOVERY_LIVE' }).last();
  await expect(outputRow).toBeVisible();
  const { x, y, height } = await outputRow.boundingBox();
  await page.mouse.move(x + 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 50, y + height / 2, { steps: 4 });
  await expect(xterm.locator('.xterm-selection div').first()).toBeVisible();
  await page.mouse.up();

  // While the connection reconnects, no terminal offers to reconnect; the shell that had exited stays closed after.
  await row(exited).click();
  await api('settings', { theme: 'tabs' });
  const held = await silentPort();
  try {
    await point(held.port);
    await retry.press('Enter');
    await waitState(s => s.connections.find(c => c.id === connection)?.status === 'connecting', 'the connection to reconnect');
    await shown('Terminal closed');
    await expect(textarea).toBeFocused();
    await expect(retry).toHaveCount(0);
    await row(first).click();
    await shown('Connecting…');
    await expect(retry).toHaveCount(0);
    await row(exited).click();
    await api('disconnect', connection);
  } finally { held.close(); }
  await shown('Disconnected');
  await api('settings', { theme: 'console' });
  await point(sshd.port);
  await retry.press('Enter');
  current = await waitState(s => s.terminals.find(t => t.id === first)?.status === 'connected', 'the cut off terminal to restart');
  assert.equal(current.terminals.find(t => t.id === exited).status, 'closed');
  await expect(row(exited)).toHaveAttribute('aria-current', 'page');
  await shown('Terminal closed');
  await expect(textarea).toBeFocused();
  await expect(retry).toBeVisible();
  await row(first).click();
  await expect(rows).toContainText('RECOVERY_LIVE');

  // Start a search during the SSH handshake and keep typing as the shell connects.
  await api('disconnect', connection);
  await shown('Disconnected');
  const find = page.getByRole('textbox', { name: 'Find in Terminal' });
  process.kill(sshd.pid, 'SIGSTOP');
  try {
    await retry.click();
    await shown('Connecting…');
    await expect(textarea).toBeFocused();
    await page.keyboard.press('Control+Shift+f');
    await expect(find).toBeFocused();
    await page.keyboard.type('RECOVERY_');
  } finally { process.kill(sshd.pid, 'SIGCONT'); }
  await waitState(s => s.terminals.find(t => t.id === first)?.status === 'connected', 'the shell to connect during a search');
  await expect(label).toHaveText('');
  await page.keyboard.type('LIVE');
  await expect(find).toHaveValue('RECOVERY_LIVE');
  await page.keyboard.press('Escape');
  await expect(textarea).toBeFocused();

  await fullscreen();
  await api('closeTerminal', first);
  await expect(row(exited)).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('html')).toHaveAttribute('data-fullscreen', 'content');
  await api('closeTerminal', exited);
  await windowed();
  await expect(page.getByLabel('Nothing Open')).toBeVisible();
  await api('disconnect', connection);
}
