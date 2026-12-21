import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { withDirectory, startSshd, launch, chooseOption } from './lib/harness.mjs';
import { tabToResults } from './lib/profile-launch.mjs';

await withDirectory('profiles', async (directory, cleanup) => {
  const sshd = await startSshd(directory);
  cleanup(sshd.stop);
  const config = join(directory, 'configuration');
  const folder = join(config, 'profiles');
  const file = id => join(folder, id + '.yaml');
  await mkdir(folder, { recursive: true });
  await writeFile(join(config, 'defaults.yaml'), `# Team profiles
port: ${sshd.port} # rig server
auth:
  method: key
  identity_files: [${JSON.stringify(sshd.identity)}]
host_keys:
  policy: accept-new
ssh:
  HostKeyAlgorithms: "+ssh-rsa"
  ServerAliveInterval: 10
`);
  await writeFile(file('alpha'), `# Edited through the form
label: Alpha
host: bücher.example.invalid
username: ""
tags:
  - " database " # team tag
auth:
  method: auto
  agent: " /tmp/agent socket "
  password:
    source: literal
    value: saved-secret
  passphrase:
    source: file
    path: "keys/passphrase "
ssh:
  Ciphers: aes256-ctr # only this cipher
`);
  await writeFile(file('beta'), 'label: Beta\nhost: 127.0.0.1\ntags: [web]\n');
  await writeFile(file('incomplete'), 'label: Template\nusername: template-user\n');
  for (let i = 0; i < 150; i++) await writeFile(file('item-' + i), `host: node-${i}.example.invalid\n`);
  const app = await launch(directory, config);
  cleanup(app.close);
  const { application, page, api, state, waitState, errors, menu } = app;
  const readProfile = async id => parse(await readFile(file(id), 'utf8'));
  const dialogs = await app.modal();
  const connect = page.locator('.connect');
  const search = connect.getByRole('combobox', { name: 'Profile or Host', exact: true });
  const selectedText = () => search.evaluate(field => field.value.slice(field.selectionStart, field.selectionEnd));
  const rows = connect.locator('.profile-item');
  const add = page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true });
  const openConnect = async () => { await add.click(); await expect(search).toBeFocused(); };
  const form = dialogs.locator('#connection-dialog');
  const notice = form.locator('.form-notice');
  const button = name => form.getByRole('button', { name, exact: true });
  const section = name => form.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
  /** Chooses one of a new profile's other actions from the menu beside Save and Connect. */
  const other = async name => {
    await button('More Actions').click();
    await menu.shown();
    await menu.choose(name);
  };
  const fieldError = path => form.locator(`[data-path="${path}"] .field-error`);
  /** Resets a field, which then takes focus. */
  const reset = async (label, name) => {
    await button(`Reset ${label}`).click();
    await expect(form.locator(`[name="${name}"]`)).toBeFocused();
  };
  const edit = async id => {
    await add.click();
    await search.fill('');
    await connect.locator(`.profile-row[data-id="${id}"] .profile-edit`).click();
    await expect(form).toBeVisible();
  };
  const newProfile = async () => {
    await add.click();
    await connect.getByRole('button', { name: 'New Profile', exact: true }).click();
    await expect(form).toBeVisible();
  };

  await openConnect();
  await expect(rows).toHaveCount(153);
  // Profiles are listed by name, with numbers in names in numeric order.
  const order = await connect.locator('.profile-row').evaluateAll(elements => elements.map(row => row.dataset.id));
  assert.deepEqual(order, ['alpha', 'beta', ...Array.from({ length: 150 }, (_, index) => `item-${index}`), 'incomplete']);
  // Each search shows its results from the top, where the chosen one is.
  await connect.locator('.picker-body').evaluate(node => { node.scrollTop = node.scrollHeight; });
  await search.fill('item');
  await expect(connect.locator('[data-chosen]')).toBeInViewport();
  const scrollBox = connect.locator('.picker-body');
  await search.press('ArrowDown');
  const position = await scrollBox.evaluate(node => node.scrollTop = 1500);
  await api('reloadConfig');
  await expect(search).toHaveValue('item');
  assert.equal(await scrollBox.evaluate(node => node.scrollTop), position);
  await page.locator('.home-button').click();
  await openConnect();
  await expect(search).toHaveValue('item');
  assert.equal(await selectedText(), 'item');
  assert.equal(await scrollBox.evaluate(node => node.scrollTop), position);
  await expect(search).toHaveAttribute('aria-activedescendant', 'connect-item-1');
  await expect(rows.nth(1)).toHaveAttribute('data-chosen');
  await tabToResults(page);
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await scrollBox.evaluate(node => node.scrollTop = 1500);
  await page.keyboard.type('item-');
  await expect(search).toHaveValue('item-');
  await expect.poll(() => scrollBox.evaluate(node => node.scrollTop)).toBe(0);
  await scrollBox.evaluate(node => node.scrollTop = 1500);
  await rename(file('item-0'), file('spare'));
  await api('reloadConfig');
  await expect(rows.first()).toHaveAttribute('data-id', 'profile:item-1');
  await expect(rows.first()).toBeInViewport();
  await rename(file('spare'), file('item-0'));
  await api('reloadConfig');
  await expect(rows.first()).toHaveAttribute('data-id', 'profile:item-0');
  // The pointer chooses a result where it is, without scrolling the results.
  const cut = await scrollBox.evaluate(node => {
    const bottom = node.getBoundingClientRect().bottom;
    return [...node.querySelectorAll('.profile-item')].findIndex(item => { const box = item.getBoundingClientRect(); return box.top < bottom - 6 && box.bottom > bottom; });
  });
  assert.ok(cut > 0, 'A result is cut off at the foot of the results');
  const scrolled = await scrollBox.evaluate(node => node.scrollTop), cutBox = await rows.nth(cut).boundingBox();
  await page.mouse.move(cutBox.x + 20, cutBox.y + 3, { steps: 4 });
  await expect(rows.nth(cut)).toHaveAttribute('data-chosen');
  assert.equal(await scrollBox.evaluate(node => node.scrollTop), scrolled, 'Pointing at a result leaves the results where they are');
  await page.mouse.move(0, 0);
  await search.fill('database');
  await search.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await selectedText(), 'database');
  await search.press('End');
  await search.press('Control+Shift+N');
  await expect.poll(selectedText).toBe('database');
  await search.press('End');
  await search.press('Tab');
  await search.click();
  assert.equal(await selectedText(), 'database');
  await search.click();
  await page.keyboard.type('s');
  await expect(search).toHaveValue('databases');
  await search.press('Tab');
  const box = await search.boundingBox();
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const suffix = await selectedText();
  assert.ok(suffix && suffix !== 'databases' && 'databases'.endsWith(suffix));
  for (const [query, id] of [['ALPHA', 'alpha'], ['database', 'alpha'], ['bücher', 'alpha'], ['template-user', 'incomplete'], ['127.0.0.1', 'beta'], ['item-149', 'item-149']]) {
    await search.fill(query);
    await expect(rows).toHaveCount(1);
    await expect(connect.locator('.profile-row')).toHaveAttribute('data-id', id);
  }
  await search.fill('no such profile');
  await expect(rows).toHaveCount(0);
  await expect(connect.getByText('No Results Found', { exact: true })).toBeVisible();
  await search.press('Enter');
  await expect(connect).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(connect).toBeVisible();
  // In the search, Up and Down move the highlight while the search keeps focus and names the highlighted result.
  await search.press('ArrowDown');
  await expect(rows.first()).toHaveAttribute('data-chosen');
  await expect(search).toHaveAttribute('aria-activedescendant', 'connect-item-0');
  await search.press('ArrowDown');
  await expect(rows.nth(1)).toHaveAttribute('data-chosen');
  await expect(search).toBeFocused();
  await page.locator('.home-button').click();
  await openConnect();
  await expect(search).not.toHaveAttribute('aria-activedescendant');
  await search.press('ArrowDown');
  await search.press('ArrowDown');
  // Tab runs from the search through the controls over the results to the highlighted one, where the arrows, Home and
  // End move focus and the highlight.
  await search.press('Tab');
  await expect(connect.getByRole('button', { name: 'Reload Configuration', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(connect.getByRole('button', { name: 'New Profile', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(rows.nth(1)).toBeFocused();
  await rows.nth(1).press('End');
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toHaveAttribute('data-chosen');
  await rows.last().press('Home');
  await expect(rows.first()).toBeFocused();
  await rows.first().press('ArrowUp');
  await expect(rows.first()).toBeFocused();
  // The results are one stop for Tab: back from one takes the last control over them, and forward returns to it.
  // Escape returns to the search with the result still highlighted.
  await rows.first().press('Shift+Tab');
  await expect(connect.getByRole('button', { name: 'New Profile', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(rows.first()).toBeFocused();
  await rows.first().press('Escape');
  await expect(search).toBeFocused();
  await expect(rows.first()).toHaveAttribute('data-chosen');
  await expect(connect).toBeVisible();
  // Right and Left move the search's caret; in the results they move between a profile and its Edit, which Enter opens
  // without connecting.
  await search.fill('alpha');
  await search.press('ArrowRight');
  await expect(search).toBeFocused();
  await tabToResults(page);
  const alphaItem = connect.locator('.profile-row[data-id="alpha"] .profile-item');
  await expect(alphaItem).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(connect.getByRole('button', { name: 'Edit Alpha', exact: true })).toBeFocused();
  await expect(alphaItem).toHaveAttribute('data-chosen');
  // The pointer over the result itself takes focus back from its Edit, so keys act on what it points at.
  const alphaBox = await alphaItem.boundingBox();
  await page.mouse.move(alphaBox.x + 20, alphaBox.y + alphaBox.height / 2, { steps: 4 });
  await expect(alphaItem).toBeFocused();
  await page.mouse.move(0, 0);
  await page.keyboard.press('ArrowRight');
  await expect(connect.getByRole('button', { name: 'Edit Alpha', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(alphaItem).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(form).toBeVisible();
  await expect(form.locator('.dialog-context')).toHaveText('alpha');
  await button('Cancel').click();
  assert.deepEqual((await state()).connections, []);
  console.log('Connect search matches labels, IDs, tags, usernames and endpoints; Up and Down move its highlight, Tab runs through the page controls to the highlighted result, the results are one stop for Tab with arrows, Home and End among them, and Right and Enter open Edit without connecting.');

  await openConnect();
  await search.fill('template-user');
  await tabToResults(page);
  await expect(connect.locator('.profile-row[data-id="incomplete"] .profile-item')).toBeFocused();
  await rm(file('incomplete'));
  await api('reloadConfig');
  // A focused result that goes away gives focus and the highlight to the result in its place.
  await expect(connect.locator('.destination-item')).toBeFocused();
  await expect(connect.locator('.destination-item')).toHaveAttribute('data-chosen');
  await expect(search).toHaveValue('template-user');
  await expect(rows).toHaveCount(0);
  await search.fill('node');
  await api('reloadConfig');
  await expect(search).toBeFocused();
  await expect(rows).toHaveCount(150);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(connect).toBeVisible();
  await search.fill('beta');
  await search.press('Enter');
  await expect(connect).toBeHidden();
  const beta = (await waitState(s => s.connections.some(c => c.profileId === 'beta' && c.status === 'connected'), 'beta connected')).connections[0].id;
  console.log('Reloading keeps the search and moves focus from a removed result to the control in its place; Escape clears the search, and Enter connects the first result.');

  await edit('alpha');
  await expect(form.locator('.dialog-context')).toHaveText('alpha');
  await expect(form.locator('#field-profile-id')).toHaveCount(0);
  await expect(button('Save')).toBeVisible();
  for (const name of ['Save and Connect', 'Connect']) await expect(button(name)).toHaveCount(0);
  await expect(form.locator('[name="label"]')).toHaveValue('Alpha');
  await expect(form.locator('[name="username"]')).toHaveValue('');
  await expect(form.locator('[name="port"]')).toHaveAttribute('placeholder', String(sshd.port));
  // Ports and SSH timings have no buttons that step them.
  await expect(form.locator(':is([data-path="port"], [data-path^="ssh."]) .number-step')).toHaveCount(0);
  await section('SSH Options');
  // A number without a value of its own shows the default's, or the built-in one.
  for (const [name, value] of [['ConnectTimeout', '15'], ['ServerAliveInterval', '10'], ['ServerAliveCountMax', '3']])
    await expect(form.locator(`[name="ssh.${name}"]`)).toHaveAttribute('placeholder', value);
  await section('Terminal');
  const webgl = form.getByRole('button', { name: 'WebGL Rendering', exact: true });
  await expect(webgl).toHaveAttribute('value', '');
  await expect(webgl).toHaveText('Inherit (Enabled)');
  await chooseOption(webgl, 'false');
  await expect(webgl).toHaveText('Disabled');
  await chooseOption(webgl, '');
  await section('Authentication');
  await expect(form.locator('[name="auth.password"]')).toHaveAttribute('value', 'literal');
  await expect(form.locator('[name="auth.password.value"]')).toHaveAttribute('placeholder', '••••••••');
  await application.evaluate(electron => {
    globalThis.rigBrowsed = 0;
    electron.dialog.showOpenDialog = async () => { globalThis.rigBrowsed++; return { canceled: true, filePaths: [] }; };
  });
  await form.locator('[data-path="auth.passphrase"]').getByRole('button', { name: 'Browse…' }).click();
  await expect.poll(() => application.evaluate(() => globalThis.rigBrowsed)).toBe(1);
  await expect(form.locator('[name="auth.passphrase.value"]')).toHaveValue('keys/passphrase ');
  await section('Algorithms');
  await expect(form.locator('[name="ssh.Ciphers"]')).toHaveValue('aes256-ctr');
  await expect(form.locator('[name="ssh.HostKeyAlgorithms"]')).toHaveAttribute('placeholder', '+ssh-rsa');
  await expect(form.locator('[name="ssh.MACs"]')).toHaveAttribute('placeholder', 'OpenSSH Default');
  await section('Connection');
  await form.locator('[name="label"]').fill('Alpha edited');
  await reset('Username', 'username');
  await form.locator('[name="port"]').fill('2222');
  await form.locator('[name="port"]').press('Enter');
  await expect(form).toBeHidden();
  assert.deepEqual(await readProfile('alpha'), {
    label: 'Alpha edited', host: 'bücher.example.invalid', tags: [' database '], port: 2222,
    auth: { method: 'auto', agent: ' /tmp/agent socket ', password: { source: 'literal', value: 'saved-secret' }, passphrase: { source: 'file', path: 'keys/passphrase ' } },
    ssh: { Ciphers: 'aes256-ctr' },
  });
  const text = await readFile(file('alpha'), 'utf8') + await readFile(join(config, 'defaults.yaml'), 'utf8');
  for (const comment of ['# Team profiles', '# rig server', '# Edited through the form', '# only this cipher']) assert.ok(text.includes(comment), comment);
  console.log('Editing shows raw profile values and inherited placeholders, offers only Save, and Enter writes only the changed and reset fields while comments stay.');

  await edit('alpha');
  // Tags are chips: Enter adds one, Backspace in an empty field takes the last back to edit, pasted lines add one each,
  // and text left in the field is kept.
  const tagField = form.locator('#field-tags');
  const chips = form.locator('.tag-chip-text');
  await tagField.fill('ops');
  await tagField.press('Enter');
  await expect(chips).toHaveText(['database', 'ops']);
  await tagField.press('Backspace');
  await expect(tagField).toHaveValue('ops');
  await expect(chips).toHaveText(['database']);
  await tagField.press('Enter');
  await tagField.evaluate(input => {
    const data = new DataTransfer();
    data.setData('text/plain', 'qa\nlab\n');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(chips).toHaveText(['database', 'ops', 'qa', 'lab']);
  // Tags match without regard to case, keeping the first spelling. Pasted lines replace the selected text, and the text
  // after the selection joins the last line.
  await tagField.fill('OPS');
  await tagField.press('Enter');
  await expect(chips).toHaveText(['database', 'ops', 'qa', 'lab']);
  await expect(tagField).toHaveValue('');
  await tagField.fill('xy-tail');
  await tagField.evaluate(input => {
    input.setSelectionRange(0, 2);
    const data = new DataTransfer();
    data.setData('text/plain', 'DATABASE\nQa\nnew');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(chips).toHaveText(['database', 'ops', 'qa', 'lab', 'new-tail']);
  await expect(tagField).toHaveValue('');
  await button('Remove new-tail').click();
  await button('Remove lab').click();
  await expect(tagField).toBeFocused();
  await tagField.fill('edge');
  await section('Authentication');
  await form.locator('[name="auth.password.value"]').fill('replaced-secret');
  await section('Algorithms');
  await reset('Ciphers', 'ssh.Ciphers');
  await button('Save').click();
  await expect(form).toBeHidden();
  const alpha = await readProfile('alpha');
  assert.match(await readFile(file('alpha'), 'utf8'), /" database " # team tag/);
  assert.deepEqual([alpha.auth.password.value, alpha.ssh, alpha.tags], ['replaced-secret', undefined, [' database ', 'ops', 'qa', 'edge']]);
  const draft = await api('profileDraft', 'alpha');
  assert.doesNotMatch(JSON.stringify(draft), /replaced-secret/);
  await assert.rejects(api('profileSave', { token: draft.token, values: {}, reset: [], connect: true }), /Save the profile before connecting/);
  await assert.rejects(api('profileConnect', { token: draft.token, values: {}, reset: [] }), /Save the profile before connecting/);
  console.log('Tags, a replaced credential and a reset table are saved; drafts hide credentials, and a saved profile connects only by its ID.');

  await edit('beta');
  await expect(notice).toBeHidden();
  await form.locator('#field-tags').fill('live');
  await form.locator('#field-tags').press('Enter');
  await expect(notice).toBeHidden();
  await form.locator('[name="label"]').fill('Beta live');
  await expect(notice).toHaveText('Changes will apply when you reconnect.');
  await section('Authentication');
  await expect(notice).toBeVisible();
  await section('Connection');
  await form.locator('[name="label"]').fill('Beta');
  await expect(notice).toBeHidden();
  await form.locator('[name="port"]').fill('70000');
  await button('Save').click();
  await expect(form.locator('[data-path="port"] .field-error')).toBeVisible();
  await expect(notice).toBeVisible();
  await api('disconnect', beta);
  await expect(notice).toBeHidden();
  await api('reconnect', beta);
  await waitState(s => s.connections.find(c => c.id === beta).status === 'connected', 'beta reconnected');
  await expect(notice).toBeVisible();
  await reset('Port', 'port');
  await form.locator('[name="label"]').fill('Beta live');
  await form.locator('[name="label"]').press('Enter');
  await expect(form).toBeHidden();
  assert.deepEqual(await readProfile('beta'), { label: 'Beta live', host: '127.0.0.1', tags: ['web', 'live'] });
  assert.deepEqual((await state()).connections.map(c => [c.id, c.label, c.status]), [[beta, 'Beta live', 'connected']]);
  console.log('A connected profile shows the reconnect notice for unsaved or invalid changes other than tags, and saving leaves its connection running.');

  await edit('alpha');
  const changed = `${await readFile(file('alpha'), 'utf8')}\n`;
  await writeFile(file('alpha'), changed);
  await form.locator('[name="label"]').fill('Conflict');
  await button('Save').click();
  await expect(form.locator('.form-error')).toContainText('Configuration changed on disk; reopen the profile');
  assert.equal(await readFile(file('alpha'), 'utf8'), changed);
  await button('Cancel').click();
  console.log('A configuration changed on disk after the form opened is not overwritten.');

  await newProfile();
  await expect(form.locator('#connection-title')).toHaveText('New Profile');
  await expect(button('Save and Connect')).toBeVisible();
  // Host comes first and the profile ID last.
  const fields = await form.locator('#connection-panel-connection').evaluate(panel => [...panel.querySelectorAll('.field-label')].map(label => label.firstChild.textContent));
  assert.deepEqual(fields, ['Host', 'Label', 'Username', 'Port', 'Tags', 'Profile ID']);
  // Host is marked required without the marker in its name.
  await expect(form.getByRole('textbox', { name: 'Host', exact: true })).toBeFocused();
  await expect(form.locator('[name="host"]')).toHaveAttribute('aria-required', 'true');
  await expect(form.locator('.field-required')).toHaveCount(1);
  await expect(form.locator('[data-path="host"] .field-required')).toBeVisible();
  await button('More Actions').click();
  assert.deepEqual(await menu.shown(), ['Save', 'Connect']);
  await menu.close();
  // A changed field is checked as focus leaves it, by the form's own checks and by the configuration's.
  await form.locator('[name="host"]').fill('x');
  await form.locator('[name="host"]').fill('');
  await form.locator('[name="host"]').press('Tab');
  await expect(fieldError('host')).toHaveText('Host is required');
  // Focus that moves to a field's own Reset button stays in the field.
  await form.locator('[name="username"]').fill('-invalid');
  await form.locator('[name="username"]').press('Tab');
  await expect(button('Reset Username')).toBeFocused();
  await expect(fieldError('username')).toBeHidden();
  await button('Reset Username').press('Tab');
  await expect(fieldError('username')).toHaveText('Invalid username');
  await form.locator('[name="port"]').fill('0');
  await form.locator('[name="port"]').blur();
  await expect(fieldError('port')).toHaveText('Enter a whole number from 1 to 65535');
  await form.locator('[name="port"]').fill('');
  await form.locator('[name="port"]').blur();
  await expect(fieldError('port')).toBeHidden();
  await reset('Username', 'username');
  await form.locator('[name="username"]').blur();
  await expect(fieldError('username')).toBeHidden();
  // The profile ID takes the configuration's format as focus leaves it, and an empty one takes the suggestion.
  const profileId = form.locator('#field-profile-id');
  for (const id of ['bad id', '__proto__']) {
    await profileId.fill(id);
    await profileId.press('Tab');
    await expect(form.locator('#field-profile-id-error')).toHaveText('Invalid profile ID');
    await expect(profileId).toHaveAttribute('aria-invalid', 'true');
  }
  await profileId.fill('');
  await profileId.blur();
  await expect(form.locator('#field-profile-id-error')).toBeHidden();
  await profileId.fill('template');
  await profileId.blur();
  await expect(form.locator('#field-profile-id-error')).toBeHidden();
  await form.locator('[name="label"]').fill('Template');
  await other('Save');
  await expect(form).toBeHidden();
  assert.deepEqual(await readProfile('template'), { label: 'Template' });
  assert.equal((await state()).connections.length, 1);
  await add.click();
  await expect(connect.locator('.profile-row[data-id="template"]')).toBeVisible();
  await newProfile();
  await form.locator('[name="label"]').fill('Gamma Server');
  await expect(form.locator('#field-profile-id')).toHaveAttribute('placeholder', 'gamma-server');
  await form.locator('[name="host"]').fill('127.0.0.1');
  // Enter saves and connects. An error shows its section and takes focus there, and Enter then tries again.
  await section('SSH Options');
  await form.locator('[name="ssh.ConnectTimeout"]').fill('bad-time');
  await section('Connection');
  await form.locator('[name="host"]').press('Enter');
  await expect(form.getByRole('tab', { name: /^SSH Options/ })).toHaveAttribute('aria-selected', 'true');
  await expect(form.locator('[name="ssh.ConnectTimeout"]')).toBeFocused();
  await expect(fieldError('ssh.ConnectTimeout')).toHaveText('OpenSSH rejected ConnectTimeout');
  await form.locator('[name="ssh.ConnectTimeout"]').fill('5m');
  await form.locator('[name="ssh.ServerAliveCountMax"]').fill('1001');
  await form.locator('[name="ssh.LogLevel"]').fill('DEBUG1');
  await form.locator('[name="ssh.ConnectTimeout"]').press('Enter');
  await expect(form).toBeHidden();
  await waitState(s => s.connections.some(c => c.profileId === 'gamma-server' && c.status === 'connected'), 'gamma connected');
  assert.deepEqual(await readProfile('gamma-server'), { label: 'Gamma Server', host: '127.0.0.1', ssh: { ConnectTimeout: '5m', ServerAliveCountMax: 1001, LogLevel: 'DEBUG1' } });
  await newProfile();
  await form.locator('#field-profile-id').fill('broken');
  await form.locator('[name="host"]').fill('127.0.0.1');
  await section('Algorithms');
  await form.locator('[name="ssh.Ciphers"]').fill('not-a-supported-cipher');
  await button('Save and Connect').click();
  await expect(fieldError('ssh.Ciphers')).toHaveText('OpenSSH rejected Ciphers');
  await assert.rejects(readProfile('broken'), { code: 'ENOENT' });
  await button('Cancel').click();
  assert.equal((await state()).connections.length, 2);
  console.log('New profiles put Host first, check changed fields as focus leaves them and save to individual files, incomplete ones included; Enter saves and connects after showing an error in its section.');

  const saved = await readdir(folder);
  await application.evaluate(({ ipcMain }) => {
    const handlers = ipcMain._invokeHandlers;
    const connect = handlers.get('request');
    globalThis.rigLate = { connect, done: false };
    handlers.set('request', async (...values) => {
      if (values[1].method !== 'profile-connect') return connect(...values);
      const id = await connect(...values);
      await new Promise(resolve => setTimeout(resolve, 800));
      globalThis.rigLate.done = true;
      return id;
    });
  });
  await newProfile();
  await form.locator('[name="host"]').fill('127.0.0.1');
  await other('Connect');
  await button('Cancel').click();
  await expect(form).toBeHidden();
  await newProfile();
  await expect(form.locator('[name="host"]')).toHaveValue('');
  await expect.poll(() => application.evaluate(() => globalThis.rigLate.done)).toBe(true);
  await page.waitForTimeout(300);
  await expect(form).toBeVisible();
  await button('Cancel').click();
  await application.evaluate(({ ipcMain }) => ipcMain._invokeHandlers.set('request', globalThis.rigLate.connect));
  await waitState(s => s.connections.some(c => !c.profileId && c.status === 'connected'), 'unsaved connection');
  const port = form.locator('[name="port"]');
  await newProfile();
  await form.locator('[name="host"]').fill('127.0.0.1');
  await port.fill('2');
  await port.press('e');
  await other('Connect');
  await expect(port).toHaveAttribute('aria-invalid', 'true');
  // Up and Down step it within its range.
  await port.fill('');
  await port.press('ArrowUp');
  await expect(port).toHaveValue('1');
  await port.press('ArrowDown');
  await expect(port).toHaveValue('1');
  await port.press('ArrowUp');
  await expect(port).toHaveValue('2');
  await port.fill('');
  // Connect leaves the profile ID unused.
  await form.locator('#field-profile-id').fill('bad id');
  await form.locator('#field-profile-id').blur();
  await expect(form.locator('#field-profile-id-error')).toHaveText('Invalid profile ID');
  await other('Connect');
  await expect(form).toBeHidden();
  await waitState(s => s.connections.filter(c => !c.profileId && c.status === 'connected').length === 2, 'second unsaved connection');
  assert.deepEqual(await readdir(folder), saved);
  console.log('A connection request finishing after Cancel leaves the next form open, a number field steps within its range, an incomplete number blocks Connect until cleared, and unsaved connections use the defaults without writing the file.');

  // The command preview copies the command it shows, and offers nothing to copy while it shows an error. In a short
  // window only the section in view scrolls, with the sections, the preview and the actions in view.
  const windowSize = await application.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; const size = window.getSize(); window.setSize(800, 500); return size; });
  await newProfile();
  await form.locator('[name="host"]').fill('example.invalid');
  await button('Preview Command').click();
  const command = form.locator('.command');
  await expect(command).toContainText('example.invalid');
  const layout = await form.evaluate(dialog => {
    const overflow = selector => { const node = dialog.querySelector(selector); return node.scrollHeight - node.clientHeight; };
    const inside = selector => { const box = dialog.querySelector(selector).getBoundingClientRect(), outer = dialog.getBoundingClientRect(); return box.top >= outer.top && box.bottom <= outer.bottom; };
    return { dialog: overflow('.form-shell') + dialog.scrollHeight - dialog.clientHeight, nav: overflow('.section-nav'), panels: overflow('.section-panels') > 0, visible: ['.section-nav', '.command-preview', '.dialog-actions'].every(inside) };
  });
  assert.deepEqual(layout, { dialog: 0, nav: 0, panels: true, visible: true });
  await expect(button('Save and Connect')).toBeInViewport();
  await expect(command).toHaveJSProperty('tabIndex', 0);
  await profileId.press('Tab');
  await expect(command).toBeFocused();
  await dialogs.keyboard.press('PageDown');
  await expect.poll(() => command.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await dialogs.keyboard.press('Tab');
  await expect(button('Copy Command')).toBeFocused();
  const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText());
  await button('Copy Command').click();
  await expect.poll(clipboard).toBe(await command.textContent());
  // Copy commits the pending tag on blur without changing the preview inputs or losing the click.
  await tagField.fill('pending');
  await expect(tagField).toBeFocused();
  await expect(chips).toHaveCount(0);
  await expect(button('Copy Command')).toBeEnabled();
  await application.evaluate(({ clipboard }) => clipboard.writeText('Before copying with a pending tag'));
  await button('Copy Command').click();
  await expect(chips).toHaveText(['pending']);
  await expect(tagField).toHaveValue('');
  await expect.poll(clipboard).toBe(await command.textContent());
  await port.fill('0');
  await expect(command).toHaveClass(/error/);
  await expect(button('Copy Command')).toBeHidden();
  await profileId.press('Tab');
  await expect(button('Preview Command')).toBeFocused();
  await button('Cancel').click();
  await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), windowSize);
  console.log('In a short window only the section in view scrolls. Copy writes a valid preview to the desktop clipboard even when the click commits a pending tag.');

  await rm(folder, { recursive: true });
  await api('reloadConfig');
  await openConnect();
  await expect(connect.getByText('No Profiles', { exact: true })).toBeVisible();
  assert.deepEqual(errors, []);
  console.log('An empty configuration shows No Profiles.');
});
