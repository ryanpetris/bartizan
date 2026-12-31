import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { get } from 'node:http';
import { WebSocket } from 'ws';
import electron from 'electron';
import { tabToResults } from './lib/profile-launch.mjs';
import { withDirectory, startSshd, sshProfile, waitFor, chooseOption, writeConfig } from './lib/harness.mjs';
import { checkFontLoading } from './lib/font-loading.mjs';
import { checkTerminalPaste, largePaste, pasteIntoTerminal } from './lib/terminal-input.mjs';
import { checkTerminalCommands } from './lib/terminal-commands.mjs';
import { checkWebAssets } from './lib/web-assets.mjs';
import { checkTerminalRecovery } from './lib/terminal-recovery.mjs';

const longHost = 'build-cache-with-a-long-name.eu-central-archive.example.invalid';

async function checkConnectLayout(connect, narrow) {
  const rows = connect.getByRole('row');
  await expect(rows).toHaveCount(2);
  await expect(connect.getByRole('columnheader')).toHaveCount(0);
  const tagged = rows.nth(0), untagged = rows.nth(1);
  const tag = tagged.getByText('web', { exact: true });
  const edit = row => row.getByRole('button', { name: /^Edit / });
  const fields = row => ['.item-label', '.item-detail'].map(selector => row.locator(selector));
  await expect(untagged.getByText(longHost, { exact: true })).toBeVisible();
  await expect(untagged.locator('.tag')).toHaveCount(0);
  const boxes = (...locators) => Promise.all(locators.map(locator => locator.boundingBox()));
  const [name, dest, otherName, otherDest, pill, action, otherAction, first, second] = await boxes(
    ...fields(tagged), ...fields(untagged), tag, edit(tagged), edit(untagged), tagged, untagged,
  );
  const aligned = (a, b) => Math.abs(a - b) <= 1;
  assert.ok(first.y + first.height <= second.y && aligned(first.x, second.x) && aligned(first.width, second.width), 'Profiles are stacked in full-width rows');
  assert.ok(aligned(action.x, otherAction.x), 'Edit stays aligned even without tags');
  assert.ok(pill.x + pill.width <= action.x, 'Tags do not overlap Edit');
  assert.ok(aligned(name.x, dest.x) && dest.y >= name.y + name.height, 'The destination sits under the profile name');
  if (narrow) {
    assert.ok(pill.y >= dest.y + dest.height, 'Tags wrap below the destination');
    assert.ok(aligned(otherName.x, otherDest.x) && otherDest.x + otherDest.width <= otherAction.x, 'The long destination fits its narrow row');
    assert.ok(await connect.locator('.picker-body').evaluate(node => node.scrollWidth <= node.clientWidth), 'Narrow Connect results do not scroll sideways');
  } else {
    const [view, toolbar, list] = await boxes(connect, connect.locator('.page-toolbar'), connect.locator('.picker-list'));
    const middle = box => box.x + box.width / 2;
    assert.ok(list.width > 760 && list.width <= 1121, 'The wide list uses the available space up to its cap');
    assert.ok(aligned(toolbar.x, list.x) && aligned(toolbar.width, list.width) && aligned(middle(view), middle(list)), 'Connect has one centered column for the toolbar and list');
    assert.ok(aligned(name.x, otherName.x) && aligned(dest.x, otherDest.x), 'Names and destinations share a left edge');
    assert.ok(pill.x >= dest.x + dest.width, 'Tags trail the destination column');
  }
  await tagged.locator('.profile-item').hover();
  assert.deepEqual(await boxes(...fields(tagged), edit(tagged)), [name, dest, action], 'Hovering does not shift the row');
  const page = connect.page(), search = connect.getByRole('combobox', { name: 'Profile or Host', exact: true });
  await page.mouse.move(0, 0);
  if (narrow) {
    assert.ok(await untagged.locator('.item-detail').evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight && node.clientHeight > 20), 'The long destination wraps without clipping');
    await search.focus();
    await tabToResults(page);
    await page.keyboard.press('ArrowDown');
    await expect(untagged.locator('.profile-item')).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(search).toBeFocused();
    await search.press('ArrowUp');
    await search.press('ArrowDown');
    await expect(search).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await tagged.locator('.item-label').hover();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
  } else {
    await search.fill('fixture');
    assert.deepEqual(await boxes(...fields(tagged), edit(tagged)), [name, dest, action], 'Filtering preserves the wide columns and Edit position');
    await search.press('Escape');
  }
}

async function checkDelayedValidation(page) {
  await page.locator('.connect .page-toolbar').getByRole('button', { name: 'New Profile', exact: true }).click();
  const form = page.locator('#connection-dialog');
  const button = name => form.getByRole('button', { name, exact: true });
  const field = name => form.locator(`[name="${name}"]`);
  const fieldError = path => form.locator(`[data-path="${path}"] .field-error`);
  const rig = await page.evaluateHandle(() => {
    const api = window.bartizan, validate = api.validateProfile;
    const rig = { hold: false, held: [], restore() { api.validateProfile = validate; } };
    api.validateProfile = input => {
      const response = validate(input);
      if (!rig.hold) return response;
      const { promise, resolve, reject } = Promise.withResolvers();
      const delivery = response.then(() => () => resolve(), error => () => reject(error));
      rig.held.push({ values: input.values, deliver: async () => (await delivery)() });
      return promise;
    };
    return rig;
  });
  const hold = active => rig.evaluate((rig, active) => { rig.hold = active; }, active);
  const held = () => rig.evaluate(rig => rig.held.map(check => check.values));
  const answer = (index = 0) => rig.evaluate(async ({ held }, index) => {
    // Settling the form's promise queues its response handler before the render frames.
    await held.splice(index, 1)[0].deliver();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, index);

  await field('host').fill('example.invalid');
  await field('port').focus();
  // A late blur result neither clears a newer error nor changes focus.
  await hold(true);
  await field('port').fill('22');
  await field('port').blur();
  await expect.poll(held).toEqual([{ host: 'example.invalid', port: 22 }]);
  await field('port').fill('70000');
  await field('name').focus();
  await expect(fieldError('port')).toHaveText('Enter a whole number from 1 to 65535');
  await answer();
  await expect(fieldError('port')).toHaveText('Enter a whole number from 1 to 65535');
  await expect(field('name')).toBeFocused();
  await field('port').fill('');
  await field('port').blur();
  await expect.poll(held).toEqual([{ host: 'example.invalid' }]);
  await answer();
  await expect(fieldError('port')).toBeHidden();
  await hold(false);

  // An error belongs to its field even when another method hides the field before the check returns.
  await form.getByRole('tab', { name: /^Authentication/ }).click();
  await chooseOption(button('Method'), 'agent');
  await chooseOption(button('Agent'), 'path');
  const agentPath = form.getByRole('textbox', { name: 'Agent Socket Path', exact: true });
  await expect(agentPath).toBeFocused();
  await hold(true);
  await agentPath.fill('$SSH_AUTH_SOCK');
  await agentPath.blur();
  await expect.poll(held).toEqual([{ host: 'example.invalid', auth: { method: 'agent', agent: '$SSH_AUTH_SOCK' } }]);
  await hold(false);
  await chooseOption(button('Method'), 'password');
  await expect(form.locator('[data-path="auth.agent"]')).toBeHidden();
  await answer();
  await expect(form.locator('.form-error')).toBeHidden();
  await chooseOption(button('Method'), 'agent');
  await expect(fieldError('auth.agent')).toHaveText('Use a literal path');
  await expect(form.locator('.form-error')).toBeHidden();
  await button('Cancel').click();
  await expect(form).toBeHidden();
  await rig.evaluate(rig => rig.restore());
  await rig.dispose();
}

for (const runtime of ['node', 'electron']) await withDirectory(`web-${runtime}`, async (directory, cleanup) => {
  const executable = runtime === 'node' ? process.execPath : process.env.BARTIZAN_EXECUTABLE ?? electron;
  const prefix = runtime === 'node' ? ['out/main/server.cjs'] : [...(process.env.BARTIZAN_EXECUTABLE ? [] : ['.']), 'serve'];
  const env = { ...process.env, DISPLAY: '', BARTIZAN_DATA_DIR: join(directory, 'state') };
  assert.equal(execFileSync(executable, [...prefix, '--help'], { env, encoding: 'utf8' }).trim(),
    'Usage: bartizan serve [--host ADDRESS] [--port PORT] [--config DIR] [--allow-remote]');
  const sshd = await startSshd(directory, { config: 'Subsystem sftp internal-sftp\n' });
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { fixture: { ...sshProfile(sshd), tags: ['web'] }, untagged: { name: 'Untagged Web', host: longHost } }, { terminal: { webgl: false }, remote_sessions: false });
  const refused = spawn(executable, [...prefix, '--host', '0.0.0.0', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let warning = ''; refused.stderr.on('data', chunk => warning += chunk);
  assert.equal(await new Promise(resolve => refused.on('exit', resolve)), 1);
  assert.match(warning, /NO AUTHENTICATION/);
  assert.match(warning, /--allow-remote/);
  const server = spawn(executable, [...prefix, '--port', '0', '--config', config], { env });
  let log = ''; server.stdout.on('data', chunk => log += chunk); server.stderr.on('data', chunk => log += chunk);
  cleanup(async () => { if (server.exitCode === null) { const exited = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await exited; } });
  const url = await waitFor(() => /Bartizan listening on (http:\/\/\S+)/.exec(log)?.[1], 'web server');
  await checkWebAssets(url);
  assert.equal((await fetch(url + '/server.cjs')).status, 404);
  assert.equal(await new Promise((resolve, reject) => { get(url, { headers: { host: 'attacker.test' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject); }), 403);
  const socketURL = url.replace('http:', 'ws:') + '/socket?client=' + '0'.repeat(32);
  const foreign = new WebSocket(socketURL, { origin: 'http://attacker.test' });
  await new Promise(resolve => foreign.on('error', resolve));
  const browser = await chromium.launch({ executablePath: process.env.BARTIZAN_CHROMIUM ?? '/usr/bin/chromium', headless: true, chromiumSandbox: true });
  cleanup(() => browser.close());
  const failedPage = await browser.newPage();
  await failedPage.routeWebSocket(/\/socket\?/, socket => socket.close());
  await failedPage.goto(url);
  await expect(failedPage.getByRole('alert')).toHaveText('Connection to Bartizan server closed.');
  await failedPage.close();
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const homeView = page.getByRole('region', { name: 'Bartizan', exact: true });
  const connect = page.locator('.connect');
  const profileRows = connect.locator('.profile-row');
  // The browser build opens on Connect too, with the keyboard in its search.
  const connectSearch = connect.getByRole('combobox', { name: 'Profile or Host', exact: true });
  await expect(connectSearch).toBeFocused();
  await checkFontLoading(page, page);
  const desktopSize = page.viewportSize();
  await checkConnectLayout(connect, false);
  await page.setViewportSize({ width: 390, height: 600 });
  await checkConnectLayout(connect, true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Connect fits a narrow window');
  await home.click();
  const homeConnect = homeView.getByRole('button', { name: 'Connect', exact: true });
  const homeFits = () => expect.poll(() => homeView.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await homeFits();
  await expect(homeView.getByRole('button', { name: 'New Profile', exact: true })).toHaveCount(0);
  await expect(homeView.getByRole('region', { name: 'Keyboard shortcuts' })).toBeVisible();
  await homeConnect.press('Enter');
  await expect(connectSearch).toBeFocused();
  await expect(connectSearch).toHaveValue('');
  await expect(profileRows).toHaveCount(2);
  await connectSearch.fill('we');
  await expect(profileRows).toHaveCount(2);
  await expect(connect.locator('.destination-item')).toBeVisible();
  await connectSearch.press('Escape');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const colorMode = page.getByRole('radiogroup', { name: 'Color Mode' });
  await expect(colorMode).toBeVisible();
  assert.equal(await page.locator('#settings-dialog').evaluate(node => getComputedStyle(node, '::backdrop').top), '0px');
  const panels = page.locator('#settings-dialog .section-panels');
  for (const section of ['Appearance', 'Terminal', 'General']) {
    await page.locator('#settings-dialog').getByRole('tab', { name: section }).click();
    assert.ok(await panels.evaluate(node => node.scrollWidth <= node.clientWidth), 'Settings fits without horizontal scrolling');
    for (const option of await colorMode.getByRole('radio').all()) {
      assert.ok(await option.evaluate(node => node.scrollWidth <= node.clientWidth), 'The full mode label fits in a narrow window');
    }
  }
  await page.locator('#settings-dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.setViewportSize(desktopSize);
  // Connect is a page of the browser build too, marking New Connection as the place in view.
  const start = page.getByRole('button', { name: 'New Connection', exact: true });
  await start.click();
  await expect(start).toHaveAttribute('aria-current', 'page');
  await expect(connectSearch).toBeFocused();
  const fixture = profileRows.filter({ has: page.getByRole('button', { name: 'Edit fixture', exact: true }) }).locator('.profile-item');
  const untagged = profileRows.filter({ has: page.getByRole('button', { name: 'Edit Untagged Web', exact: true }) }).locator('.profile-item');
  await connectSearch.press('ArrowDown');
  await expect(fixture).toHaveAttribute('data-chosen');
  await connectSearch.press('ArrowDown');
  await expect(untagged).toHaveAttribute('data-chosen');
  await connectSearch.press('ArrowUp');
  await expect(fixture).toHaveAttribute('data-chosen');
  // Tab past the page's controls takes focus to the chosen result; Right moves to its Edit, and
  // Escape back to the search, from where Tab returns to the result itself.
  await tabToResults(page);
  await expect(fixture).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(connect.getByRole('button', { name: 'Edit fixture', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(connectSearch).toBeFocused();
  await tabToResults(page);
  await expect(fixture).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(connectSearch).toBeFocused();
  // Tooltips draw in a layer of the page that lets the pointer through; they name a control once the pointer rests on it,
  // beside the rail's, or the keyboard reaches it, and go as the pointer leaves or with Escape.
  const tip = page.locator('.tooltip-layer .tooltip'), search = await connectSearch.boundingBox();
  await page.mouse.move(search.x + search.width / 2, search.y + search.height / 2);
  await start.hover();
  await expect(tip).toHaveText('New Connection');
  const control = await start.boundingBox(), shown = await tip.boundingBox();
  assert.ok(shown.x >= control.x + control.width, 'A rail tooltip shows beside its control');
  assert.equal(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.tooltip')), { x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 }), false, 'The pointer passes through a tooltip');
  await page.mouse.move(search.x + search.width / 2, search.y + search.height / 2);
  await expect(tip).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Reload Configuration', exact: true })).toBeFocused();
  await expect(tip).toHaveText('Reload Configuration');
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await home.click();
  await expect(page.locator('.connect')).toBeHidden();
  const api = (name, ...args) => page.evaluate(({ name, args }) => window.bartizan[name](...args), { name, args });
  assert.deepEqual(await api('capabilities'), { embeddedBrowser: false, localFiles: false, externalBrowser: false, vnc: false });
  await assert.rejects(api('newBrowser', 'missing'), /Unsupported operation/);
  await assert.rejects(api('newVnc', 'missing'), /desktop app/);
  await page.evaluate(() => { window.rigOutput = ''; window.bartizan.onEvent(event => { if (event.type === 'state') window.rigState = event.state; if (event.type === 'data') window.rigOutput = (window.rigOutput + event.data).slice(-65536); }); });
  await page.evaluate(async () => {
    const clipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    try { await window.bartizan.copy('Browser clipboard fallback'); }
    finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard }); }
  });
  await start.click();
  if (runtime === 'node') await checkDelayedValidation(page);
  // Let the shell produce output before the browser finishes loading xterm.
  const xterm = Promise.withResolvers();
  const chunk = '**/assets/xterm-*.js';
  await page.route(chunk, async route => {
    await xterm.promise;
    await route.continue();
  }, { times: 1 });
  await Promise.all([page.waitForRequest(chunk), fixture.click()]);
  await page.waitForFunction(() => window.rigState?.terminals[0]?.status === 'connected');
  const terminal = await page.evaluate(() => window.rigState.terminals[0].id);
  await api('input', terminal, "printf 'WEB_%s\\n' READY\n");
  await page.waitForFunction(() => window.rigOutput.includes('WEB_READY'));
  xterm.resolve();
  await expect(page.locator('.xterm-rows')).toContainText('WEB_READY');
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
  const connection = await page.evaluate(() => window.rigState.connections[0].id);
  await assert.rejects(api('file', null, { action: 'list', path: '.' }), /desktop app/);
  const roundTrip = await page.evaluate(async directory => {
    const path = directory + '/binary';
    const file = request => window.bartizan.file(window.rigState.connections[0].fileSession, request);
    const handle = await file({ action: 'open', path, write: true });
    const bytes = crypto.getRandomValues(new Uint8Array(65536));
    await file({ action: 'write', handle, data: bytes });
    await file({ action: 'close', handle, commit: true });
    const reader = await file({ action: 'open', path, write: false });
    let received = 0;
    for (;;) {
      const data = await file({ action: 'read', handle: reader });
      if (!data.length) break;
      if (!data.every(byte => byte === bytes[received++])) throw new Error('Binary content changed');
    }
    await file({ action: 'close', handle: reader });
    await file({ action: 'delete', path: directory, names: ['binary'] });
    return received;
  }, directory);
  assert.equal(roundTrip, 65536);
  console.log('Web clients can exchange binary files over SFTP and cannot browse the server disk.');
  await page.setViewportSize({ width: 390, height: 600 });
  await home.click();
  await expect(homeView.getByRole('button', { name: 'Show fixture', exact: true })).toBeInViewport();
  await homeFits();
  await homeView.locator('.home-item').click();
  await expect(page.locator(`.nav-item[data-kind="terminal"][data-id="${terminal}"]`)).toHaveAttribute('aria-current', 'page');
  await page.setViewportSize(desktopSize);
  console.log(`${runtime}: Home fits a narrow window, opens the selected terminal, and opens the full Connect list.`);
  await page.locator(`.connection-chip[data-id="${connection}"] .connection-titles`).click();
  await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
  await api('resize', terminal, 1201, 1301);
  await api('input', terminal, 'stty size\n');
  await page.waitForFunction(() => window.rigOutput.includes('1301 1201'));
  await api('resize', terminal, 80, 24);
  await checkTerminalPaste(page, data => api('input', terminal, data), () => page.evaluate(() => window.rigOutput));
  // The terminal copies to a clipboard the rig can read back.
  await page.evaluate(() => {
    window.rigClipboard = { original: navigator.clipboard, text: '' };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.rigClipboard.text = text; }, readText: async () => window.rigClipboard.text } });
  });
  await checkTerminalCommands({
    page,
    send: data => api('input', terminal, data),
    clipboard: { read: () => page.evaluate(() => window.rigClipboard.text), write: text => page.evaluate(text => { window.rigClipboard.text = text; }, text) },
    menuPage: async () => page,
    fontSize: () => page.evaluate(() => window.rigState.settings.terminal.font_size),
    setTheme: async theme => {
      await api('settings', { ui: { theme } });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    },
    narrow: width => page.setViewportSize(width ? { width, height: 600 } : desktopSize),
  });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: window.rigClipboard.original }));
  // Output keeps pace with the page, so Ctrl+C during a flood of output returns the prompt promptly.
  const rows = page.locator('.terminal-surface:not([hidden]) .xterm-rows');
  await api('input', terminal, "exec env -u ENV HISTFILE=/dev/null PS1='WEB''_PROMPT$ ' /bin/sh -i\n");
  await expect(rows).toContainText('WEB_PROMPT$');
  await api('input', terminal, 'yes\n');
  await expect(rows).not.toContainText('WEB_PROMPT$');
  await page.waitForTimeout(2000);
  const interrupted = Date.now();
  await api('input', terminal, '\x03');
  await expect(rows).toContainText('WEB_PROMPT$', { timeout: 5000 });
  console.log(`${runtime}: Ctrl+C during a flood of output returns the prompt in ${Date.now() - interrupted} ms.`);
  // A client that never acknowledges output does not hold the terminal back, and is disconnected once far behind.
  const lagging = new WebSocket(socketURL, { origin: url });
  cleanup(() => lagging.terminate());
  const laggingClosed = new Promise(resolve => lagging.once('close', resolve));
  await new Promise((resolve, reject) => { lagging.once('open', resolve); lagging.once('error', reject); });
  await api('input', terminal, 'seq 1 1500000; echo SEQ_$((6*7))\n');
  assert.equal(await Promise.race([laggingClosed, new Promise(resolve => setTimeout(resolve, 60000, 'open'))]), 1013);
  await page.waitForFunction(() => window.rigOutput.includes('SEQ_42'), undefined, { timeout: 60000 });
  // A page whose socket drops reconnects, applies the state it missed, keeps its terminals' contents and continues with
  // live output. Sockets opened while `held` reach no server and stay open until released.
  const routed = await browser.newPage();
  routed.on('pageerror', error => errors.push(error.message));
  const servers = [], held = [], routedInput = [];
  let holding = false, interruptPaste = false;
  await routed.routeWebSocket(/\/socket\?/, socket => {
    if (holding) { held.push(socket); return; }
    const upstream = socket.connectToServer();
    servers.push(upstream);
    socket.onMessage(message => {
      const request = JSON.parse(message);
      if (request.method === 'input') {
        routedInput.push(request.args[0]);
        if (interruptPaste) {
          interruptPaste = false;
          holding = true;
          void upstream.close();
          return;
        }
      }
      upstream.send(message);
    });
  });
  await routed.goto(url);
  await routed.locator(`.connection-chip[data-id="${connection}"] .connection-titles`).click();
  await routed.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
  const routedRows = routed.locator('.terminal-surface:not([hidden]) .xterm-rows');
  await api('input', terminal, "printf 'BEFORE_%s\\n' DROP\n");
  await expect(routedRows).toContainText('BEFORE_DROP');
  const routedDraft = await routed.evaluate(() => window.bartizan.profileDraft());
  const lost = routed.getByText('Connection to Bartizan server closed.', { exact: true });
  const sink = await api('newTerminal', connection);
  await page.waitForFunction(id => window.rigState.terminals.some(t => t.id === id && t.status === 'connected'), sink);
  const sinkFile = join(directory, 'paste-prefix');
  await api('input', sink, `stty raw -echo; printf '\\033[?2004hPASTE_SINK_%s\\r\\n' READY; exec cat > '${sinkFile}'\n`);
  await routed.locator(`[data-kind="terminal"][data-id="${sink}"]`).click();
  await expect(routedRows).toContainText('PASTE_SINK_READY');
  await routed.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: () => new Promise(resolve => { window.rigClipboardRead = resolve; }),
    } });
  });
  await routed.locator('.terminal-surface:not([hidden]) .xterm-screen').click({ button: 'right' });
  await routed.getByRole('menuitem', { name: 'Paste', exact: true }).click();
  await routed.waitForFunction(() => window.rigClipboardRead);
  interruptPaste = true;
  await pasteIntoTerminal(routed, largePaste);
  await expect(lost).toBeVisible();
  await expect(routed.getByText('Terminal input interrupted.', { exact: true })).toBeVisible();
  await waitFor(() => held.length, 'a held reconnection');
  const missed = await api('newTerminal', connection);
  await api('input', terminal, "printf 'MISSED_%s\\n' OUTPUT\n");
  await page.waitForFunction(() => window.rigOutput.includes('MISSED_OUTPUT'));
  holding = false;
  for (const socket of held) await socket.close();
  await expect(routed.locator(`[data-kind="terminal"][data-id="${missed}"]`)).toBeVisible();
  await expect(lost).toBeHidden();
  assert.equal(servers.length, 2);
  await routed.evaluate(async () => {
    window.rigClipboardRead('LATE CLIPBOARD');
    await Promise.resolve();
    await window.bartizan.capabilities();
  });
  assert.deepEqual(routedInput, [sink], 'Neither the dropped paste nor delayed clipboard input reaches the replacement socket');
  assert.equal((await stat(sinkFile)).size, 0);
  await routed.evaluate(token => window.bartizan.validateProfile({ token, values: { host: '127.0.0.1' }, reset: [] }), routedDraft.token);
  await routed.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click();
  await routed.evaluate(id => window.bartizan.input(id, "printf 'AFTER_%s\\n' DROP\n"), terminal);
  await expect(routedRows).toContainText('AFTER_DROP');
  await expect(routedRows).toContainText('BEFORE_DROP');
  await expect(routedRows).not.toContainText('MISSED_OUTPUT');
  await routed.close();
  await api('closeTerminal', sink);
  await api('closeTerminal', missed);
  await page.locator('.connection-add').click();
  await page.getByRole('menuitem', { name: 'Terminal', exact: true }).click();
  await page.waitForFunction(() => window.rigState.terminals.length === 2);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.locator(`[data-kind="terminal"][data-id="${terminal}"]`).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Move Down', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  const popupEvent = page.waitForEvent('popup');
  await page.evaluate(() => window.bartizan.openLink('', 'https://example.com/'));
  const popup = await popupEvent; await popup.close();
  // A terminal's link menu is drawn in the page at the pointer, and opens the chosen link.
  await page.evaluate(id => window.bartizan.linkMenu(id, ['https://example.com/one', 'https://example.com/two'], { x: 120, y: 140 }), terminal);
  const linkMenu = page.getByRole('menu');
  await expect(linkMenu.getByRole('menuitem')).toHaveText(['https://example.com/one', 'https://example.com/two']);
  assert.deepEqual(await linkMenu.evaluate(node => { const box = node.getBoundingClientRect(); return [box.x, box.y]; }), [120, 140]);
  const linkPopup = page.waitForEvent('popup');
  await linkMenu.getByRole('menuitem', { name: 'https://example.com/two', exact: true }).click();
  await (await linkPopup).close();
  await expect(linkMenu).toHaveCount(0);
  // Keys move through it, and Escape returns focus to where it was.
  const row = page.locator(`[data-kind="terminal"][data-id="${terminal}"]`);
  await row.focus();
  await page.evaluate(id => window.bartizan.linkMenu(id, ['https://example.com/one', 'https://example.com/two'], { x: 120, y: 140 }), terminal);
  await expect(linkMenu).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(linkMenu.getByRole('menuitem', { name: 'https://example.com/two', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(linkMenu.getByRole('menuitem', { name: 'https://example.com/one', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(linkMenu).toHaveCount(0);
  await expect(row).toBeFocused();
  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { ui: { theme } });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const fullscreen = page.getByRole('button', { name: 'Toggle Fullscreen' });
    await fullscreen.click();
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', 'content');
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), true);
    await expect(page.getByRole('status').and(page.locator('.fullscreen-hint'))).toHaveText('Press F11 to exit fullscreen');
    await page.waitForTimeout(4200);
    await expect(page.locator('.fullscreen-hint')).toHaveCount(0);
    await expect(fullscreen).toBeHidden();
    await page.keyboard.press('F11');
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await fullscreen.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Fullscreen Window', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', 'window');
    await fullscreen.click();
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
    await page.evaluate(() => document.documentElement.requestFullscreen());
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', 'window');
    await fullscreen.click();
    await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);


    const count = await page.evaluate(() => window.rigState.terminals.length);
    await page.locator('.connection-add').click();
  await page.getByRole('menuitem', { name: 'Terminal', exact: true }).click();
    await page.waitForFunction(count => window.rigState.terminals.length === count + 1, count);
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.locator('.connection-chip').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'New Terminal', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'New Browser', exact: true })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'New VNC…', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    const backgrounds = {};
    for (const appearance of ['light', 'dark', 'system']) {
      await page.emulateMedia({ colorScheme: appearance === 'light' ? 'dark' : 'light' });
      await api('settings', { ui: { color_mode: appearance } });
      const effective = appearance === 'system' ? await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : appearance;
      await expect(page.locator('html')).toHaveAttribute('data-appearance', effective);
      backgrounds[appearance] = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg-main'));
      if (appearance === 'dark') assert.notEqual(backgrounds.light, backgrounds.dark, 'Theme colors follow appearance despite the opposite OS preference');
      if (appearance === 'system') assert.equal(backgrounds.system, backgrounds.light);
      await api('reportError', { source: 'rig', message: `Web error ${appearance}` });
      await page.getByText(`Web error ${appearance}`, { exact: true }).last().click();
      await expect(page.locator('#errors-dialog')).toBeVisible();
      await page.locator('#errors-dialog').getByRole('button', { name: 'Close', exact: true }).click();
      await expect(page.locator('#errors-dialog')).toBeHidden();
    }
  }
  assert.equal(browser.contexts().flatMap(context => context.pages()).length, 1, 'Notifications stay in the app page');
  const second = await browser.newPage(); await second.goto(url);
  await second.waitForFunction(() => window.bartizan);
  for (const client of [page, second]) {
    await client.evaluate(() => {
      window.historyLengths = [];
      window.bartizan.onEvent(event => {
        if (event.type === 'monitor') window.historyLengths.push(event.sample.history.length);
      });
    });
  }
  await api('monitor', connection);
  await page.waitForFunction(() => window.historyLengths.at(-1) >= 2);
  assert.deepEqual(await second.evaluate(() => window.historyLengths), []);
  await second.evaluate(id => window.bartizan.monitor(id), connection);
  await second.waitForFunction(() => window.historyLengths.length > 0);
  assert.ok(await second.evaluate(() => window.historyLengths[0] >= 3));
  await api('monitor', null);
  const samples = await page.evaluate(() => window.historyLengths.length);
  await second.waitForFunction(() => window.historyLengths.length >= 2);
  assert.equal(await page.evaluate(() => window.historyLengths.length), samples);
  const firstDraft = await api('profileDraft');
  await second.evaluate(() => window.bartizan.profileDraft());
  const changes = { token: firstDraft.token, values: { host: '127.0.0.1' }, reset: [] };
  await api('validateProfile', changes);
  await second.close();
  await api('settings', { ui: { theme: 'rail' } });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'rail');
  const terminalIds = await page.evaluate(() => window.rigState.terminals.map(item => item.id));
  for (const id of terminalIds) await api('closeTerminal', id);
  await page.waitForFunction(() => !window.rigState.terminals.length);
  await page.locator('.connection-chip .connection-titles').click();
  await page.setViewportSize({ width: 360, height: 600 });
  const nothing = page.getByRole('region', { name: 'Nothing Open' });
  const newTerminal = nothing.getByRole('button', { name: 'New Terminal', exact: true });
  await expect(newTerminal).toBeInViewport({ ratio: 1 });
  assert.ok(await newTerminal.evaluate(button => button.scrollWidth <= button.clientWidth), 'The narrow action fits its label');
  await expect(nothing.getByRole('button', { name: 'New Browser' })).toHaveCount(0);
  await newTerminal.click();
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
  await api('disconnect', connection);
  await page.waitForFunction(() => window.rigState.connections[0].status === 'closed');
  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { ui: { theme } });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const message = `Disconnected in ${theme}`;
    await api('reportError', { source: 'rig', message });
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: message });
    for (const size of [desktopSize, { width: 360, height: 600 }]) {
      await page.setViewportSize(size);
      await expect(toast).toBeInViewport({ ratio: 1 });
      await expect.poll(() => toast.evaluate((node, theme) => {
        const box = node.getBoundingClientRect();
        const area = document.querySelector(theme === 'rail' ? '.rail-panel' : '.main').getBoundingClientRect();
        return box.left >= area.left && box.top >= area.top && box.right <= area.right && box.bottom <= area.bottom;
      }, theme)).toBe(true);
      await page.locator('.connection-reconnect:visible').click({ trial: true });
    }
    await page.setViewportSize(desktopSize);
    await page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea').focus();
    await page.keyboard.press('Control+Shift+f');
    await page.getByRole('button', { name: 'Close Find' }).click();
    await home.click();
    await page.locator('.home-connect').click({ trial: true });
    await page.locator('.home-card').getByRole('button', { name: 'Reconnect' }).click({ trial: true });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await page.locator('.home-card-head').click();
  }
  await checkTerminalRecovery({
    page, api, state: () => page.evaluate(() => window.rigState), config, sshd,
    sizes: [[desktopSize.width, desktopSize.height], [481, 600], [390, 650], [360, 600]], resize: (width, height) => page.setViewportSize({ width, height }), holdReply: true,
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-appearance', await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  assert.deepEqual(errors, []);
  console.log(`${runtime}: web terminals, flow control, reconnection, capabilities, direct terminal creation, context menus, tooltips, external links, settings, error dialogs and independent profile drafts work without a desktop window.`);
});
