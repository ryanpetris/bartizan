import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { withDirectory, launch, waitFor } from './lib/harness.mjs';
import { connectSearch, openConnect, leaveConnect } from './lib/profile-launch.mjs';

await withDirectory('config', async (directory, cleanup) => {
  const data = join(directory, 'state');
  const file = join(data, 'settings.toml');
  let app;
  cleanup(() => app?.close());
  const start = async (config, options) => {
    const previous = app;
    app = undefined;
    await previous?.close();
    app = await launch(directory, config, options);
    return app;
  };
  /** Saves a profile through the profile form's API and waits until the application lists it. */
  const saveProfile = async (id, root) => {
    const draft = await app.api('profileDraft');
    assert.equal(draft.file, join(root, 'profiles'));
    await app.api('profileSave', { token: draft.token, id, values: { host: 'example.invalid' }, reset: [], connect: false });
    await app.waitState(s => s.profiles.some(p => p.id === id), `profile ${id}`);
  };

  let { page, state, waitState } = await start(undefined, {
    beforeReload: async (page, application) => {
      await waitFor(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), 'the window to open');
      assert.ok(await page.locator('.connect').isVisible(), 'Connect is visible when the window opens');
      await expect(connectSearch(page.locator('.connect'))).toBeFocused();
    },
  });
  assert.equal((await state()).file, file);
  assert.deepEqual((await readdir(data)).sort(), ['config.toml']);
  assert.equal(await readFile(join(data, 'config.toml'), 'utf8'), 'version = 3\n');
  await assert.rejects(access(file), { code: 'ENOENT' });
  // Connect keeps its initial search focus, and Home offers a direct way to create the first profile.
  let connect = page.locator('.connect');
  await expect(connectSearch(connect)).toBeFocused();
  const empty = connect.locator('.empty-state').filter({ hasText: 'No Profiles' });
  await expect(empty).toBeVisible();
  await expect(empty.getByRole('button', { name: 'New Profile', exact: true })).toBeVisible();
  await leaveConnect(page);
  const home = page.getByRole('region', { name: 'Bartizan', exact: true });
  const homeConnect = home.getByRole('button', { name: 'Connect', exact: true });
  const newProfile = home.getByRole('button', { name: 'New Profile', exact: true });
  const shortcuts = home.getByRole('region', { name: 'Keyboard shortcuts', exact: true });
  await expect(shortcuts.getByText('Ctrl+Shift+N', { exact: true })).toBeVisible();
  await expect(homeConnect).toHaveText('Connect');
  await homeConnect.focus();
  await page.keyboard.press('Tab');
  await expect(newProfile).toBeFocused();
  await page.keyboard.press('Enter');
  const form = (await app.modal()).locator('#connection-dialog');
  await expect(form.locator('#connection-title')).toHaveText('New Profile');
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toBeHidden();
  await expect(home).toBeVisible();
  await homeConnect.click();
  await expect(connectSearch(connect)).toBeFocused();
  assert.doesNotMatch(await connect.innerText(), /settings\.toml/);
  await leaveConnect(page);
  await assert.rejects(access(join(data, 'profiles')), { code: 'ENOENT' });
  await saveProfile('fixture', data);
  assert.equal(parse(await readFile(join(data, 'profiles/fixture.toml'), 'utf8')).host, 'example.invalid');
  console.log('The first launch creates the default configuration, and profiles save to it.');

  const defaults = join(data, 'defaults.toml');
  const source = 'port = 2201';
  await writeFile(defaults, source);
  connect = await openConnect(page);
  const reload = connect.getByRole('button', { name: 'Reload Configuration', exact: true });
  await reload.click();
  await waitState(s => s.defaults.port === 2201, 'reloaded defaults');
  await writeFile(defaults, 'port = [\n');
  await reload.click();
  await expect(connect.getByRole('alert')).toContainText('Invalid TOML');
  const failed = await waitState(s => s.configError, 'configuration error');
  assert.match(failed.configError, /defaults\.toml/);
  assert.equal(failed.defaults.port, 2201);
  assert.deepEqual(failed.profiles.map(p => p.id), ['fixture']);
  await writeFile(defaults, source);
  await reload.click();
  await expect(connect.getByRole('alert')).toBeHidden();
  await waitState(s => !s.configError, 'recovered configuration');
  await leaveConnect(page);
  console.log('Reloading applies a changed configuration and keeps the last valid one when the file is malformed.');

  const executable = await app.application.evaluate(({ app }) => ({ path: process.execPath, args: process.defaultApp ? [app.getAppPath()] : [] }));
  const other = join(directory, 'other');
  const child = spawn(executable.path, [...executable.args, '--config', other], { cwd: directory, env: { ...process.env, BARTIZAN_DATA_DIR: data, XDG_CACHE_HOME: join(directory, 'other-cache'), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || directory }, stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, output);
  } finally { clearTimeout(timer); }
  const after = await state();
  assert.equal(after.file, file);
  assert.equal(after.defaults.port, 2201);
  await assert.rejects(access(other), { code: 'ENOENT' });
  await assert.rejects(access(join(directory, 'other-cache', 'bartizan')), { code: 'ENOENT' });
  console.log('A second instance exits without creating or opening its configuration.');

  const profile = await app.application.evaluate(({ app }) => app.getPath('userData'));
  assert.ok(profile.startsWith(join(directory, 'cache', 'bartizan', 'electron-')));
  await app.close();
  app = undefined;
  assert.deepEqual((await readdir(data)).sort(), ['config.toml', 'defaults.toml', 'profiles']);
  await rm(profile, { recursive: true });
  ({ state } = await start());
  assert.deepEqual((await state()).profiles.map(p => p.id), ['fixture']);
  const custom = join(directory, 'nested', 'custom');
  ({ state } = await start(custom));
  const fresh = await state();
  assert.equal(fresh.file, join(custom, 'settings.toml'));
  assert.equal(fresh.configError, undefined);
  assert.deepEqual(fresh.profiles, []);
  await saveProfile('custom', custom);
  assert.equal(parse(await readFile(join(custom, 'profiles/custom.toml'), 'utf8')).host, 'example.invalid');
  ({ state } = await start());
  const restored = await state();
  assert.equal(restored.file, file);
  assert.deepEqual(restored.profiles.map(p => p.id), ['fixture']);
  assert.deepEqual(app.errors, []);
  console.log('An explicit --config path is created and used for that launch only; the default configuration is kept.');

  await writeFile(join(data, 'profiles/fixture.toml'), `host = "example.invalid"
[auth]
method = "key"
identity_files = ["keys/work"]
`);
  await symlink('fixture.toml', join(data, 'profiles/alias.toml'));
  await writeFile(defaults, '# port = 2201\n');
  await writeFile(file, 'appearance = "dark"\nterminalAppearance = "dark"\nfuture = true\n');
  await app.api('reloadConfig');
  const draft = await app.api('profileDraft', 'fixture');
  assert.equal(draft.file, join(data, 'profiles/fixture.toml'));
  await app.api('settings', { terminalLigatures: false });
  await app.api('settings', { appearance: 'light' });
  await app.api('profileSave', { token: draft.token, values: { label: 'Edited', auth: { method: 'auto' } }, reset: [], connect: false });
  assert.deepEqual({ ...parse(await readFile(file, 'utf8')) }, { appearance: 'light', terminalAppearance: 'dark', terminalLigatures: false });
  assert.deepEqual((await state()).profiles.map(p => [p.id, p.spec.label]), [['alias', 'Edited'], ['fixture', 'Edited']]);
  const saved = parse(await readFile(draft.file, 'utf8'));
  assert.deepEqual({ ...saved.auth }, { method: 'auto', identity_files: ['keys/work'] });
  assert.equal(saved.host, 'example.invalid');

  const original = join(directory, 'original');
  await mkdir(join(original, 'profiles'), { recursive: true });
  const marker = join(original, 'config.toml');
  await writeFile(join(original, 'config.yaml'), 'version: 2\n');
  await writeFile(join(original, 'settings.yaml'), 'terminalFontSize: 18\n');
  await writeFile(join(original, 'defaults.yaml'), 'port: 2222\n');
  const target = join(directory, 'work.yaml');
  await writeFile(target, 'host: example.invalid\n');
  await symlink(target, join(original, 'profiles/work.yaml'));
  await writeFile(join(original, 'profiles/invalid.yaml'), 'port: broken\n');
  ({ state } = await start(original, { continueOnError: true }));
  const converted = await state();
  assert.match(converted.configError, /invalid\.yaml/);
  assert.equal(converted.settings.terminalFontSize, 18);
  assert.equal(converted.defaults.port, 2222);
  assert.deepEqual(converted.profiles.map(p => p.id), ['work']);
  assert.equal(await readFile(marker, 'utf8'), 'version = 3\n');
  assert.deepEqual((await readdir(original)).sort(), ['config.toml', 'defaults.toml', 'profiles', 'settings.toml']);
  assert.deepEqual((await readdir(join(original, 'profiles'))).sort(), ['invalid.yaml', 'work.toml']);
  assert.ok((await lstat(join(original, 'profiles/work.toml'))).isFile());
  assert.equal(await readFile(target, 'utf8'), 'host: example.invalid\n');
  await writeFile(marker, 'version = 99\n');
  await assert.rejects(app.api('reloadConfig'), /unsupported version/);
  assert.equal((await state()).profiles[0].id, 'work');
  await assert.rejects(app.api('settings', { appearance: 'light' }), /unsupported version/);
  const pending = await app.api('profileDraft');
  await assert.rejects(app.api('profileSave', { token: pending.token, id: 'new', values: {}, reset: [], connect: false }), /unsupported version/);
  console.log('Startup converts valid version 2 files. An unsupported version blocks reload and saves.');

  const restricted = join(directory, 'restricted');
  const profiles = join(restricted, 'profiles');
  await mkdir(profiles, { recursive: true });
  await writeFile(join(restricted, 'config.yaml'), 'version: 2\n');
  await writeFile(join(restricted, 'settings.yaml'), 'terminalFontSize: 18\n');
  await chmod(profiles, 0o000);
  try {
    ({ state } = await start(restricted, { continueOnError: true }));
    assert.equal((await state()).settings.terminalFontSize, 18);
    assert.match((await state()).configError, /profiles/);
    ({ state } = await start(restricted, { continueOnError: true }));
    assert.equal((await state()).settings.terminalFontSize, 18);
    assert.deepEqual((await readdir(restricted)).sort(), ['config.toml', 'profiles', 'settings.toml']);
  } finally { await chmod(profiles, 0o700); }
  console.log('An unreadable profiles directory leaves converted settings available.');
});
