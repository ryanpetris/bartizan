import { execFileSync } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { networkInterfaces, userInfo } from 'node:os';
import { join } from 'node:path';
import { withDirectory, publicKeyOf, startSshd, launch, waitFor, writeConfig } from './lib/harness.mjs';
import { tabToResults } from './lib/profile-launch.mjs';

const scoped = process.env.BARTIZAN_RIG_SCOPED_IPV6 ?? Object.entries(networkInterfaces()).flatMap(([name, addresses]) => (addresses ?? [])
  .filter(address => address.family === 'IPv6' && address.address.startsWith('fe80:'))
  .map(address => `${address.address}%${name}`))[0];

await withDirectory('connect', async (directory, cleanup) => {
  const alternate = join(directory, 'alternate');
  execFileSync('ssh-keygen', ['-q', '-t', 'ecdsa', '-N', '', '-f', alternate]);
  const configLines = `HostKey ${alternate}\n` + (scoped ? `ListenAddress ${scoped}\n` : '');
  const sshd = await startSshd(directory, { host: '::1', config: configLines });
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { loopback: { name: 'IPv6 profile', host: '[::1]' } }, { remote_sessions: false }, {
    port: sshd.port, auth: { method: 'key', key_files: [sshd.identity] }, trust: { on_unknown: 'accept-new' },
  });
  const profileFile = join(config, 'profiles/loopback.yaml'), defaults = join(config, 'defaults.yaml');
  const source = await readFile(profileFile, 'utf8'), shared = await readFile(defaults, 'utf8');
  const app = await launch(directory, config);
  cleanup(app.close);
  const { page, api, waitState, recordOutput, output, errors } = app;
  const dialogs = await app.modal();
  const connect = page.locator('.connect');
  const search = connect.getByRole('combobox', { name: 'Profile or Host', exact: true });
  const options = connect.locator('.picker-list').locator('.profile-item, .destination-item');
  const directOption = connect.locator('.destination-item');
  const add = page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true });
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const homeView = page.getByRole('region', { name: 'Bartizan', exact: true });
  /** Shows Connect, which marks New Connection as the place in view and takes the focus into its search. */
  const openConnect = async () => {
    await add.click();
    await expect(add).toHaveAttribute('aria-current', 'page');
    await expect(search).toBeFocused();
  };
  /** Leaves Connect for the home page. */
  const leaveConnect = async () => {
    await home.click();
    await expect(connect).toBeHidden();
    await expect(add).not.toHaveAttribute('aria-current');
  };
  const nothingOpen = page.getByRole('region', { name: 'Nothing Open', exact: true });
  // The window opens on Connect, where the first key typed goes to the search.
  await expect(add).toHaveAttribute('aria-current', 'page');
  await expect(search).toBeFocused();
  await page.keyboard.type('l');
  await expect(search).toHaveValue('l');
  await search.fill('');
  await recordOutput();

  const connectWithPin = async publicKey => {
    await writeFile(profileFile, stringify({ ...parse(source), trust: { on_unknown: 'ask', pinned: [publicKeyOf(publicKey)] } }));
    await api('reloadConfig');
    return api('connect', { profileId: 'loopback' });
  };
  await page.evaluate(() => {
    window.rigSawPinPrompt = false;
    window.rigStopWatchingPins = window.bartizan.onEvent(event => {
      if (event.type === 'state' && event.state.challenges.length) window.rigSawPinPrompt = true;
    });
  });
  const matched = await connectWithPin(alternate + '.pub');
  await waitState(s => s.terminals.some(t => t.connectionId === matched && t.status === 'connected'), 'connection with a matching host key pin');
  await api('disconnect', matched);
  await api('removeConnection', matched);

  const mismatched = await connectWithPin(`${sshd.identity}.pub`);
  const refused = await waitState(s => s.challenges.length || s.connections.some(c => c.id === mismatched && c.status === 'closed'), 'mismatching host key pin to be refused');
  const failedConnection = refused.connections.find(c => c.id === mismatched);
  assert.equal(failedConnection?.exitCode, 1);
  assert.ok(failedConnection.failure);
  assert.equal(failedConnection.failureCode, 'host-key-mismatch');
  const refusedTerminal = refused.terminals.find(t => t.connectionId === mismatched);
  await waitFor(async () => /Host key does not match any configured public key/.test(await output(refusedTerminal.id)), 'host key mismatch diagnostic');
  assert.equal(await page.evaluate(() => { window.rigStopWatchingPins(); return window.rigSawPinPrompt; }), false);
  await leaveConnect();
  await expect(homeView.getByText(/^Connection failed.*1$/)).toBeVisible();
  await expect(homeView.locator('.home-card .status-dot')).toHaveCount(1);
  await expect(homeView.locator('.connection-alert')).toHaveCount(0);
  const reason = homeView.getByText(failedConnection.failure, { exact: true });
  await expect(reason).toBeVisible();
  const textBox = await reason.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  });
  await page.mouse.move(textBox.x, textBox.y + textBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(textBox.x + textBox.width, textBox.y + textBox.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(homeView).toBeVisible();
  assert.equal(await page.evaluate(() => getSelection().toString()), failedConnection.failure);
  await reason.click();
  await expect(homeView).toBeHidden();
  await home.click();
  await homeView.getByRole('button', { name: 'Edit Host Keys' }).click();
  const editor = dialogs.locator('#connection-dialog');
  await expect(editor.locator('#connection-panel-host-keys')).toBeVisible();
  const pins = editor.locator('[data-path="trust.pinned"]');
  await pins.getByRole('button', { name: `Remove ${publicKeyOf(`${sshd.identity}.pub`)}` }).click();
  await pins.getByRole('textbox').fill(publicKeyOf(sshd.hostKey));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toBeHidden();
  await homeView.getByRole('button', { name: 'Reconnect', exact: true }).click();
  const corrected = await waitState(s => s.connections.find(c => c.id === mismatched)?.status === 'connected', 'connection with the edited public key');
  assert.equal(corrected.connections.find(c => c.id === mismatched).failureCode, undefined);
  await openConnect();
  await api('disconnect', mismatched);
  await api('removeConnection', mismatched);
  await writeFile(profileFile, source);
  await api('reloadConfig');
  console.log('A matching public key connects. A mismatch fails without prompting.');

  // Connections made through the API leave Connect in view. Returning Home has no connection panel.
  await expect(connect).toBeVisible();
  await leaveConnect();
  await expect(homeView.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await expect(page.locator('.rail-panel')).toHaveCount(0);
  await expect(home).toHaveAttribute('aria-current', 'page');
  await homeView.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText('IPv6 profile');
  const profileIcon = options.first().locator('.identicon');
  await expect(profileIcon).toBeVisible();
  const profilePattern = await profileIcon.innerHTML();
  await writeFile(profileFile, source.replace('IPv6 profile', 'Renamed profile'));
  await api('reloadConfig');
  await expect(options.first()).toContainText('Renamed profile');
  assert.equal(await profileIcon.innerHTML(), profilePattern, 'A display name change keeps the profile icon');
  await writeFile(profileFile, source);
  await api('reloadConfig');
  await expect(options.first()).toContainText('IPv6 profile');
  await search.fill('[::1]:22');
  await expect(directOption).toHaveAccessibleName('Connect to [::1]:22');
  await search.fill('::1');
  await expect(options).toHaveCount(2);
  await expect(options.first()).toContainText('IPv6 profile');
  await expect(options.last()).toHaveAccessibleName(`Connect to [::1]:${sshd.port}`);
  await expect(connect.locator('.profile-row + .destination-row')).toHaveCount(1);
  // The first result is chosen, and shows it while the search has focus.
  await expect(options.first()).toHaveAttribute('data-chosen');
  await expect(options.last()).not.toHaveAttribute('data-chosen');
  const background = locator => locator.evaluate(node => getComputedStyle(node).backgroundColor);
  const highlighted = await background(options.first());
  assert.notEqual(highlighted, await background(options.last()), 'The chosen result is highlighted');
  // A pointer press that leaves a result without choosing it highlights nothing.
  const pressed = await options.last().boundingBox();
  await page.mouse.move(pressed.x + 20, pressed.y + pressed.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await page.waitForTimeout(100);
  await expect(connect).toBeVisible();
  assert.notEqual(await background(options.last()), highlighted, 'A pressed result is not highlighted');
  // A moving pointer chooses the result under it, with the same highlight, while the search keeps focus.
  await search.fill('');
  await search.fill('::1');
  const under = async locator => {
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 });
  };
  await under(options.last());
  await expect(options.last()).toHaveAttribute('data-chosen');
  await expect(search).toBeFocused();
  assert.equal(await background(options.last()), highlighted, 'The result under the pointer has the highlight');
  await page.mouse.move(5, 5);
  await expect(options.last()).toHaveAttribute('data-chosen');
  // An unfiltered hover clears on leaving the list; keyboard selection remains.
  for (const query of ['', '   ']) {
    await search.fill(query);
    await under(options.first());
    await expect(options.first()).toHaveAttribute('data-chosen');
    await page.mouse.move(5, 5);
    await expect(connect.locator('[data-chosen]')).toHaveCount(0);
    await expect(search).not.toHaveAttribute('aria-activedescendant');
    await under(options.first());
    await search.press('ArrowDown');
    await page.mouse.move(5, 5);
    await expect(options.first()).toHaveAttribute('data-chosen');
  }
  await search.fill('');
  await tabToResults(page);
  await under(options.first());
  await page.mouse.move(5, 5);
  await expect(options.first()).toBeFocused();
  await expect(options.first()).toHaveAttribute('data-chosen');
  // With focus in the results, focus follows the pointer, and its ring shows only once a key is pressed.
  await search.fill('');
  await search.fill('::1');
  await tabToResults(page);
  await expect(options.first()).toBeFocused();
  await under(options.last());
  await expect(options.last()).toBeFocused();
  await expect(options.last()).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('ArrowUp');
  await expect(options.first()).toBeFocused();
  await expect(options.first()).toHaveAttribute('data-chosen');
  await expect(options.first()).not.toHaveCSS('outline-style', 'none');
  await page.mouse.move(5, 5);
  await search.fill('[::1]');
  await expect(options).toHaveCount(2);
  await expect(options.first()).toHaveAttribute('data-chosen');
  await leaveConnect();
  await page.keyboard.press('Control+Shift+N');
  await expect(search).toBeFocused();
  await leaveConnect();
  console.log('Connect lists every profile, then a direct connection when the search names a destination, and highlights the first result once there is text; Ctrl+Shift+N opens it.');

  // A connection made through the interface is shown; one made through the API is chosen from the rail.
  const directPatterns = new Map();
  let openedFromEmpty = false;
  const trustOnce = async () => {
    const prompt = dialogs.locator('#auth-dialog');
    await expect(prompt).toContainText(publicKeyOf(sshd.hostKey));
    await prompt.getByRole('button', { name: 'Trust Once' }).click();
  };
  const verify = async (host, profileId, username, { choose = false, preview } = {}) => {
    if (!profileId) await trustOnce();
    const state = await waitState(s => s.connections.length === 1 && s.terminals[0]?.status === 'connected', `connection to ${host}`);
    const [connection] = state.connections, [terminal] = state.terminals;
    const icon = page.locator(`.connection-chip[data-id="${connection.id}"] .identicon`);
    await expect(icon).toBeVisible();
    const pattern = await icon.innerHTML();
    if (preview) assert.equal(pattern, preview, 'The destination row matches the connected badge');
    if (profileId) assert.equal(pattern, profilePattern, 'The profile list and connected badge share an icon');
    else {
      const target = JSON.stringify([host, username]);
      if (directPatterns.has(target)) assert.equal(pattern, directPatterns.get(target), 'A direct connection keeps its icon across sessions');
      directPatterns.set(target, pattern);
    }
    assert.deepEqual({ host: connection.host, profileId: connection.profileId, username: connection.username }, { host, profileId, username });
    await expect(connect).toBeHidden();
    await expect(dialogs.locator('#connection-dialog')).toBeHidden();
    if (choose) await page.locator(`.connection-chip[data-id="${connection.id}"] .connection-titles`).click();
    // The terminal comes into view with focus; New Connection stays in the rail beside the panel.
    await expect(page.locator(`[data-kind="terminal"][data-id="${terminal.id}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
    await expect(home).not.toHaveAttribute('aria-current');
    const button = await add.boundingBox(), panel = await page.locator('.rail-panel').boundingBox();
    assert.ok(button.x >= 0 && button.x + button.width <= panel.x, 'New Connection sits in the rail');
    await api('input', terminal.id, "printf 'DIRECT_%s\\n' READY\n");
    await waitFor(async () => (await output(terminal.id)).includes('DIRECT_READY'), 'terminal output');
    await api('closeTerminal', terminal.id);
    assert.equal((await waitState(s => !s.terminals.length, 'terminal closed')).connections[0].status, 'connected');
    // The connection stays in view with nothing open, offering what it can open; Home returns to the home page, and arrow
    // keys run from it down the rail.
    await expect(nothingOpen).toBeVisible();
    await expect(nothingOpen).toContainText('Nothing Open');
    const newTerminal = nothingOpen.getByRole('button', { name: 'New Terminal', exact: true });
    await expect(newTerminal).toBeVisible();
    await expect(nothingOpen.getByRole('button', { name: 'New Browser', exact: true })).toBeVisible();
    if (!openedFromEmpty) {
      openedFromEmpty = true;
      await newTerminal.click();
      const opened = (await waitState(s => s.terminals[0]?.status === 'connected', 'terminal from Nothing Open')).terminals[0];
      await expect(page.locator(`[data-kind="terminal"][data-id="${opened.id}"]`)).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
      await api('closeTerminal', opened.id);
      await waitState(s => !s.terminals.length, 'terminal from Nothing Open closed');
      await expect(nothingOpen).toBeVisible();
    }
    await expect(page.locator('.rail-panel')).toHaveCount(1);
    await home.click();
    await expect(page.locator('.home-view')).toBeVisible();
    await expect(nothingOpen).toBeHidden();
    await expect(page.locator('.rail-panel')).toHaveCount(0);
    await expect(home).toHaveAttribute('aria-current', 'page');
    await expect(home).toBeFocused();
    await openConnect();
    await page.keyboard.type('::1');
    await expect(search).toHaveValue('::1');
    const destinationIcon = connect.locator('.destination-item .identicon');
    await expect(destinationIcon).toBeVisible();
    if (!profileId && !username && host === '::1') assert.equal(await destinationIcon.innerHTML(), pattern, 'The destination row shows the same icon');
    await leaveConnect();
    await home.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator(`.connection-chip[data-id="${connection.id}"] .connection-titles`)).toBeFocused();
    // Removing the connection in view from its panel returns to the home page, with focus on Home.
    await page.keyboard.press('Enter');
    await expect(page.locator('.rail-panel')).toHaveCount(1);
    // Choosing a connection moves focus into it on the next frame.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await api('disconnect', connection.id);
    const remove = page.locator('.rail-panel .connection-remove');
    await expect(remove).toBeVisible();
    // A closed connection has nothing to open.
    await expect(nothingOpen).toBeVisible();
    await expect(nothingOpen.getByRole('button')).toHaveCount(0);
    await remove.focus();
    await page.keyboard.press('Enter');
    await waitState(s => !s.connections.length, 'connection removed');
    await expect(page.locator('.home-view')).toBeVisible();
    await expect(home).toBeFocused();
  };
  await openConnect();
  await search.fill('::1');
  await search.press('Enter');
  await verify('::1', 'loopback', undefined);
  // Enter connects the result the arrows highlight.
  await openConnect();
  await search.fill('::1');
  await search.press('ArrowDown');
  await expect(options.last()).toHaveAttribute('data-chosen');
  await search.press('Enter');
  await verify('::1', undefined, undefined);
  for (const destination of ['[::1]', `${userInfo().username}@[::1]`]) {
    await openConnect();
    await search.fill(destination);
    const preview = await directOption.locator('.identicon').innerHTML();
    await directOption.click();
    await verify('::1', undefined, destination.includes('@') ? userInfo().username : undefined, { preview });
  }
  console.log('Enter connects the selected IPv6 result. Bracketed destinations use the configured defaults.');
  if (scoped) {
    await openConnect();
    await search.fill(scoped);
    await expect(options).toHaveCount(1);
    await search.press('Enter');
    await verify(scoped, undefined, undefined);
    console.log('A scoped link-local IPv6 destination connects.');
  } else console.log('No link-local IPv6 interface is available; the scoped destination was not tried.');

  await openConnect();
  await connect.locator('.page-toolbar').getByRole('button', { name: 'New Profile', exact: true }).click();
  await expect(connect).toBeVisible();
  const form = dialogs.locator('#connection-dialog');
  await expect(form.locator('#connection-title')).toHaveText('New Profile');
  await form.locator('#field-host').fill('[::1]');
  await form.getByRole('button', { name: 'More Actions', exact: true }).click();
  await app.menu.shown();
  await app.menu.choose('Connect');
  await verify('::1', undefined, undefined);
  await api('connect', { host: '[::1]' });
  await verify('::1', undefined, undefined, { choose: true });
  console.log('The New Profile form and a host target connect to a bracketed IPv6 address.');

  await writeFile(defaults, stringify({ ...parse(shared), user: userInfo().username }));
  await api('reloadConfig');
  await openConnect();
  await search.fill('[::1]');
  const defaultUserPreview = await directOption.locator('.identicon').innerHTML();
  await directOption.click();
  await verify('::1', undefined, userInfo().username, { preview: defaultUserPreview });
  await writeFile(defaults, shared);
  await api('reloadConfig');
  console.log('Quick-connect icons match their connection badges with explicit, default and omitted usernames.');

  await writeFile(defaults, stringify({ ...parse(shared), port: 1 }));
  await api('reloadConfig');
  for (const destination of [`[::1]:${sshd.port}`, `${userInfo().username}@[::1]:${sshd.port}`]) {
    await openConnect();
    await search.fill(destination);
    await expect(options).toHaveCount(1);
    await expect(options.first()).toHaveAccessibleName(`Connect to ${destination}`);
    await search.press('Enter');
    await verify('::1', undefined, destination.includes('@') ? userInfo().username : undefined);
  }
  await writeFile(defaults, shared);
  await api('reloadConfig');
  console.log('Explicit IPv6 ports connect through SSH and override the configured default.');

  // A destination naming a direct connection's host, username and port, with or without its defaults, brings that
  // connection into view; a disconnected one connects again. A profile for the same host keeps a connection of its own.
  await openConnect();
  await search.fill('[::1]');
  await directOption.click();
  await trustOnce();
  const { connections: [direct], terminals: [directTerminal] } = await waitState(s => s.connections.length === 1 && s.terminals[0]?.status === 'connected', 'direct connection');
  const directView = page.locator(`[data-kind="terminal"][data-id="${directTerminal.id}"]`);
  await expect(directView).toHaveAttribute('aria-current', 'page');
  for (const destination of [`${userInfo().username}@[::1]:${sshd.port}`, '0:0:0:0:0:0:0:1']) {
    await home.click();
    await openConnect();
    await search.fill(destination);
    await expect(options.last()).toHaveClass(/destination-item/);
    await options.last().click();
    await expect(connect).toBeHidden();
    await expect(directView).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
    const state = await app.state();
    assert.deepEqual([state.connections.map(c => c.id), state.terminals.map(t => t.id)], [[direct.id], [directTerminal.id]], destination);
  }
  await api('disconnect', direct.id);
  await waitState(s => s.connections[0].status === 'closed', 'direct connection closed');
  await openConnect();
  await search.fill('::1');
  await search.press('ArrowDown');
  await search.press('Enter');
  await trustOnce();
  const reconnected = await waitState(s => s.connections[0].status === 'connected' && s.terminals.some(t => t.status === 'connected'), 'direct connection reconnected');
  assert.deepEqual(reconnected.connections.map(c => c.id), [direct.id]);
  const shown = page.locator('[data-kind="terminal"][aria-current="page"]');
  await expect(shown).toHaveAttribute('data-status', 'connected');
  const shownId = await shown.getAttribute('data-id');
  assert.equal((await app.state()).terminals.find(t => t.id === shownId)?.connectionId, direct.id);
  await openConnect();
  await expect(search).toHaveValue('::1');
  await expect(directOption).toHaveAttribute('data-chosen');
  await search.press('ArrowUp');
  await search.press('Enter');
  const both = await waitState(s => s.connections.length === 2 && s.connections.every(c => c.status === 'connected'), 'profile beside the direct connection');
  assert.deepEqual(both.connections.map(c => c.profileId).sort(), ['loopback', undefined].sort());
  const profile = both.connections.find(c => c.profileId === 'loopback').id;
  const selectedTerminal = id => page.locator(`.nav-item[data-kind="terminal"][data-id="${id}"]`);
  const showProfile = page.getByRole('button', { name: 'Show IPv6 profile', exact: true });
  const cards = homeView.getByRole('list').filter({ has: showProfile }).getByRole('listitem');
  const profileCard = cards.filter({ has: showProfile });
  const directCard = cards.filter({ hasNot: showProfile });
  const second = await api('newTerminal', profile);
  await waitState(s => s.terminals.some(t => t.id === second && t.status === 'connected'), 'second profile terminal');
  await api('input', second, "printf '\\033]0;Home terminal fixture\\007'; read rig_home_title\n");
  await leaveConnect();
  await expect(cards).toHaveCount(2);
  const [panel, view] = await Promise.all([profileCard.boundingBox(), homeView.boundingBox()]);
  assert.ok(Math.abs(panel.width - 680) <= 1, 'Home cards use the full design width in a roomy window');
  assert.ok(Math.abs(panel.x + panel.width / 2 - view.x - view.width / 2) <= 1, 'The live panel is centered');
  await expect(profileCard.getByText('Connected', { exact: true })).toBeVisible();
  await expect(profileCard.getByText(`[::1]:${sshd.port}`, { exact: true })).toBeVisible();
  await expect(showProfile).toHaveAccessibleDescription(`[::1]:${sshd.port}`);
  await showProfile.click();
  await expect(page.locator(`.connection-chip[data-id="${profile}"] .connection-titles`)).toHaveAttribute('aria-current', 'true');
  await leaveConnect();
  const homeTerminal = profileCard.getByRole('button', { name: 'Home terminal fixture', exact: true });
  await expect(homeTerminal).toBeVisible();
  await homeTerminal.press('Enter');
  await expect(selectedTerminal(second)).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-helper-textarea')).toBeFocused();
  await leaveConnect();
  // The status text is part of the card's main target. It reopens the last terminal from this connection.
  const status = await profileCard.getByText('Connected', { exact: true }).boundingBox();
  await page.mouse.click(status.x + status.width / 2, status.y + status.height / 2);
  await expect(selectedTerminal(second)).toHaveAttribute('aria-current', 'page');

  for (const { id } of both.terminals.filter(t => t.connectionId === direct.id)) await api('closeTerminal', id);
  await leaveConnect();
  await expect(directCard.getByText('Nothing Open', { exact: true })).toBeVisible();
  await directCard.getByRole('button', { name: 'New Terminal', exact: true }).click();
  const opened = (await waitState(s => s.terminals.some(t => t.connectionId === direct.id && t.status === 'connected'), 'terminal opened from Home')).terminals.find(t => t.connectionId === direct.id);
  await expect(selectedTerminal(opened.id)).toHaveAttribute('aria-current', 'page');
  await api('disconnect', direct.id);
  await leaveConnect();
  await expect(directCard.getByText('Disconnected', { exact: true })).toBeVisible();
  await directCard.getByRole('button', { name: 'Reconnect', exact: true }).click();
  await trustOnce();
  await waitState(s => s.connections.some(c => c.id === direct.id && c.status === 'connected'), 'connection reconnected from Home');
  await expect(homeView).toBeHidden();
  console.log('Home shows live connection state and opens the chosen connection or terminal. It can open a terminal or reconnect from the card.');

  for (const { id } of both.connections) { await api('disconnect', id); await api('removeConnection', id); }
  await waitState(s => !s.connections.length, 'connections removed');
  console.log('A destination matching a direct connection, by explicit or default username and port, focuses it or connects it again; a profile for the same host connects separately.');

  await openConnect();
  await search.fill('[::1');
  await expect(options).toHaveCount(1);
  await expect(options.first()).toHaveClass(/profile-item/);
  for (const invalid of ['@host', 'host:65536', '[::2', '999.1.1.1']) {
    await search.fill(invalid);
    await expect(options).toHaveCount(0);
    await expect(connect.getByText('No Results Found', { exact: true })).toBeVisible();
    await search.press('Enter');
    await page.waitForTimeout(200);
    assert.equal((await app.state()).connections.length, 0, invalid);
  }
  await leaveConnect();
  assert.deepEqual(parse(await readFile(profileFile, 'utf8')).trust.pinned, [publicKeyOf(sshd.hostKey)]);
  assert.equal(await readFile(defaults, 'utf8'), shared);
  assert.deepEqual(errors, []);
  console.log('Invalid destinations that match no profile offer nothing to connect, and only the saved profile records its public key.');
});
