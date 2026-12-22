import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { withDirectory, launch, chooseOption, selectList } from './lib/harness.mjs';
import { openSettings, closeSettings, chooseAppearance, colorMode, listBackground, showSection } from './lib/settings.mjs';

const defaults = { remote_sessions: true, ui: { color_mode: 'system', theme: 'rail', font: 'Inter', focus_outlines: 'auto' }, terminal: { color_mode: 'dark', font: 'JetBrains Mono', font_size: 13, ligatures: true, webgl: true, scrollback: 5000 } };
const dialogBackground = { dark: 'rgb(33, 35, 45)', light: 'rgb(255, 255, 255)' };
const menuBackground = { dark: 'rgb(39, 42, 53)', light: 'rgb(255, 255, 255)' };
const railBackground = { dark: 'rgb(15, 16, 21)', light: 'rgb(228, 229, 238)' };
const pageBackground = { dark: 'rgb(26, 28, 35)', light: 'rgb(252, 252, 253)' };

await withDirectory('appearance', async (directory, cleanup) => {
  const config = join(directory, 'settings.yaml');
  const saved = async () => parse(await readFile(config, 'utf8'));
  let app;
  cleanup(() => app?.close());
  const start = async (continueOnError = false) => {
    const previous = app;
    app = undefined;
    await previous?.close();
    app = await launch(directory, directory, { colorScheme: null, continueOnError });
    return app;
  };
  const themeSource = () => app.application.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  const colorScheme = mode => app.page.waitForFunction(mode => getComputedStyle(document.documentElement).colorScheme === mode, mode);
  const settingsDialog = () => dialog;
  const mode = name => colorMode(settingsDialog(), name);
  const fontChoice = () => settingsDialog().getByRole('button', { name: 'Font', exact: true });
  const family = () => settingsDialog().getByRole('textbox', { name: 'Font Family', exact: true });
  const size = () => settingsDialog().getByRole('spinbutton', { name: 'Font Size', exact: true });
  const failure = `Could not save settings ${config}`;
  const section = name => showSection(settingsDialog(), name);

  let { page, state, api } = await start();
  assert.equal((await state()).settings.ui.color_mode, 'system');
  assert.equal(await themeSource(), 'system');
  let dialog = await openSettings(page);
  await expect(mode('system')).toBeFocused();
  await expect(mode('system')).toBeChecked();
  await expect(mode('system')).toHaveCSS('outline-style', 'none');
  await dialog.page().keyboard.press('Tab');
  await dialog.page().keyboard.press('Shift+Tab');
  await expect(mode('system')).toBeFocused();
  await expect(mode('system')).toHaveCSS('outline-style', 'solid');
  await mode('system').click();
  await expect(mode('system')).toHaveCSS('outline-style', 'none');
  const outlines = dialog.getByRole('switch', { name: 'Always Show Focus Outlines' });
  await section('General');
  await expect(dialog.getByRole('switch', { name: 'Remote Sessions', exact: true })).toBeVisible();
  await outlines.click();
  await expect(outlines).toBeChecked();
  await closeSettings(page);
  dialog = await openSettings(page);
  await expect(mode('system')).toHaveCSS('outline-style', 'solid');
  await section('General');
  await outlines.click();
  await expect(outlines).not.toBeChecked();
  await closeSettings(page);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
  for (const appearance of ['dark', 'light']) {
    await chooseAppearance(app, appearance);
    await colorScheme(appearance);
    assert.equal(await themeSource(), appearance);
    await expect(page.locator('.rail')).toHaveCSS('background-color', railBackground[appearance]);
    dialog = await openSettings(page);
    await expect(dialog).toHaveCSS('background-color', dialogBackground[appearance]);
    await section('Terminal');
    assert.equal(await listBackground(fontChoice()), menuBackground[appearance], `Settings options follow ${appearance} appearance`);
    await expect(dialog).toHaveJSProperty('open', true);
    await closeSettings(page);
    await page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true }).click();
    const connect = page.locator('.connect');
    await expect(connect).toBeVisible();
    await expect(page.locator('.main')).toHaveCSS('background-color', pageBackground[appearance]);
    await connect.locator('.page-toolbar').getByRole('button', { name: 'New Profile', exact: true }).click();
    const form = (await app.modal()).locator('#connection-dialog');
    await expect(form).toHaveCSS('background-color', dialogBackground[appearance]);
    await form.getByRole('tab', { name: 'Authentication', exact: true }).click();
    assert.equal(await listBackground(form.locator('#field-auth-method')), menuBackground[appearance], `Connection form options follow ${appearance} appearance`);
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(form).toBeHidden();
  }
  await chooseAppearance(app, 'dark');
  await colorScheme('dark');
  console.log('Appearance is chosen in Settings without connections and themes the rail, dialogs and option lists.');

  // Color Mode is a radio group: the arrow keys, Home and End move its choice, which applies at once, as a click does.
  dialog = await openSettings(page);
  let keys = dialog.page().keyboard;
  await expect(mode('dark')).toBeFocused();
  for (const [key, appearance] of [['ArrowRight', 'system'], ['ArrowLeft', 'dark'], ['Home', 'system'], ['End', 'dark'], ['ArrowUp', 'light']]) {
    await keys.press(key);
    await expect(mode(appearance), key).toBeFocused();
    await expect(mode(appearance), key).toBeChecked();
    await expect.poll(async () => (await state()).settings.ui.color_mode, key).toBe(appearance);
  }
  await colorScheme('light');
  await mode('dark').click();
  await expect.poll(async () => (await state()).settings.ui.color_mode).toBe('dark');
  await colorScheme('dark');
  await expect(dialog.getByRole('radiogroup', { name: 'Color Mode', exact: true }).getByRole('radio', { checked: true })).toHaveCount(1);
  await closeSettings(page);
  console.log('Color Mode moves with the arrow keys and the pointer, and applies each choice at once.');

  // A select's list opens from the keyboard with its value checked and no option highlighted; keys and typing move
  // through it, Up and Down from the checked option at first, Enter and Space choose, and Escape and Tab close it
  // unchanged, each returning focus to the select.
  await page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true }).click();
  await page.locator('.connect .page-toolbar').getByRole('button', { name: 'New Profile', exact: true }).click();
  const form = (await app.modal()).locator('#connection-dialog');
  await form.getByRole('tab', { name: 'Host Keys', exact: true }).click();
  const policy = () => form.locator('#field-host-keys-on-unknown');
  keys = form.page().keyboard;
  const option = (list, value) => list.locator(`[role="option"][data-value="${value}"]`);
  const opened = async () => {
    const list = await selectList(policy());
    await expect(list).toBeFocused();
    await expect(list.locator('[role="option"]:focus')).toHaveCount(0);
    return list;
  };
  await policy().focus();
  await keys.press('ArrowDown');
  let list = await opened();
  await expect(option(list, '')).toHaveAttribute('aria-selected', 'true');
  await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
  await expect(list.locator('[aria-selected]')).toHaveCount(1);
  assert.equal(await list.getAttribute('aria-label'), 'On Unknown');
  const inherit = (await option(list, '').innerText()).trim();
  const listKeys = list.page().keyboard;
  for (const [key, value] of [['ArrowDown', 'builtin'], ['End', 'ignore'], ['Home', ''], ['ArrowDown', 'builtin'], ['ArrowUp', ''], ['PageDown', 'ignore'], ['PageUp', ''], ['r', 'reject']]) {
    await listKeys.press(key);
    await expect(option(list, value), key).toBeFocused();
  }
  // A press on the list's padding, above its options, keeps the keyboard in the list.
  const edge = await list.boundingBox(),
    inset = await list.evaluate(node => { const style = getComputedStyle(node); return { border: parseFloat(style.borderTopWidth), padding: parseFloat(style.paddingTop) }; });
  assert.ok(inset.padding >= 2, 'The list has padding above its options');
  await list.page().mouse.click(edge.x + edge.width / 2, edge.y + inset.border + inset.padding / 2);
  await expect(option(list, 'reject')).toBeFocused();
  await listKeys.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(policy()).toBeFocused();
  await keys.press('Enter');
  list = await opened();
  // Enter with no option highlighted closes the list unchanged.
  await listKeys.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(policy()).toBeFocused();
  await keys.press('ArrowUp');
  list = await opened();
  await listKeys.press('ArrowUp');
  await expect(option(list, '')).toBeFocused();
  await listKeys.press('ArrowDown');
  await listKeys.press('Tab');
  await expect(policy()).not.toHaveCSS('box-shadow', 'none');
  await expect(list).toHaveCount(0);
  await expect(policy()).toBeFocused();
  await expect(policy()).toHaveAttribute('value', '');
  await expect(policy()).toHaveText(inherit);
  await expect(policy()).toHaveAccessibleDescription(inherit);
  // Typing on the select opens its list at the option it finds, and typing that finds none leaves it closed.
  await keys.press('x');
  await expect(policy()).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(600);
  await keys.press('i');
  list = await selectList(policy());
  await expect(option(list, 'ignore')).toBeFocused();
  await listKeys.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(policy()).toBeFocused();
  await expect(policy()).toHaveText('Ignore');
  await expect(policy()).toHaveAttribute('value', 'ignore');
  await keys.press(' ');
  list = await opened();
  await expect(option(list, 'ignore')).toHaveAttribute('aria-selected', 'true');
  // The moving pointer takes the focus to the option under it, which a click chooses.
  await option(list, 'reject').hover();
  await expect(option(list, 'reject')).toBeFocused();
  await listKeys.press(' ');
  await expect(list).toHaveCount(0);
  await expect(policy()).toHaveAttribute('value', 'reject');
  // A click on the select's label focuses it and leaves its list closed; a click on the select opens it.
  await form.getByRole('tab', { name: /^Host Keys/ }).focus();
  await form.locator('label[for="field-host-keys-on-unknown"]').click();
  await expect(policy()).toBeFocused();
  await expect(policy()).toHaveAttribute('aria-expanded', 'false');
  await policy().click();
  list = await opened();
  await listKeys.press('Escape');
  await expect(list).toHaveCount(0);
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toBeHidden();
  console.log('A select opens from the keyboard with its value checked, and keys, typing and the pointer move through its list and choose; its label only focuses it.');

  for (const patch of [{ ui: { color_mode: 'invalid' } }, { terminal: { color_mode: 'system' } }, { terminal: { font_size: 7 } }, { terminal: { font_size: 33 } }, { terminal: { font_size: 12.5 } }, { terminal: { font: 'x'.repeat(257) } }, { terminal: { font: 'Bad\nFont' } }, { unknown: true }]) {
    await assert.rejects(api('settings', patch), undefined, JSON.stringify(patch));
  }
  assert.deepEqual((await state()).settings, { ...defaults, ui: { ...defaults.ui, color_mode: 'dark' } });
  assert.equal(await themeSource(), 'dark');
  console.log('Invalid settings are rejected without changing the saved settings.');

  dialog = await openSettings(page);
  await mode('light').click();
  await colorScheme('light');
  await expect.poll(async () => (await saved())?.ui?.color_mode).toBe('light');
  await section('Terminal');
  await expect(mode('dark')).toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Ligatures', exact: true })).toBeChecked();
  assert.ok(await mode('match').evaluate(button => button.scrollWidth <= button.clientWidth), 'Match App fits in the color mode control');
  await expect(dialog.locator('.font-sample')).toHaveCSS('background-color', pageBackground.dark);
  await expect(dialog).toHaveCSS('background-color', dialogBackground.light);
  await mode('dark').press('Home');
  await expect(mode('match')).toBeChecked();
  await expect(dialog.locator('.font-sample')).toHaveCSS('background-color', pageBackground.light);
  await expect.poll(async () => (await saved()).terminal.color_mode).toBe('match');
  await chooseOption(fontChoice(), { label: 'Custom' });
  await expect(family()).toBeFocused();
  await family().fill('  Bartizan Rig Mono  ');
  await family().press('Enter');
  await expect.poll(async () => (await saved())?.terminal?.font).toBe('Bartizan Rig Mono');
  await size().fill('7');
  await expect(size()).toHaveAttribute('aria-invalid', 'true');
  await size().press('Enter');
  await expect(size()).toHaveValue('13');
  assert.equal((await state()).settings.terminal.font_size, 13);
  await size().fill('12.5');
  await expect(size()).toHaveAttribute('aria-invalid', 'true');
  await size().press('ArrowDown');
  await expect.poll(async () => (await saved())?.terminal?.font_size).toBe(12);
  await size().fill('12.5');
  await size().press('ArrowUp');
  await expect.poll(async () => (await saved())?.terminal?.font_size).toBe(13);
  await size().fill('32');
  await size().press('Enter');
  const sample = dialog.locator('.font-sample');
  await expect(sample).toHaveCSS('font-size', '32px');
  assert.ok(await sample.evaluate(node => node.scrollWidth <= node.clientWidth), 'The full font sample fits at the largest size');
  await size().fill('21');
  await size().press('Enter');
  await expect.poll(async () => (await saved())?.terminal?.font_size).toBe(21);
  // Each step saves at once.
  await size().press('ArrowUp');
  await expect.poll(async () => (await saved())?.terminal?.font_size).toBe(22);
  await size().locator('..').getByRole('button', { name: 'Decrease', exact: true }).click();
  await expect.poll(async () => (await saved())?.terminal?.font_size).toBe(21);
  await expect(size()).toBeFocused();
  const scrollback = dialog.getByRole('spinbutton', { name: 'Scrollback' });
  await expect(scrollback).toHaveValue('5000');
  await scrollback.fill('0');
  await scrollback.press('Enter');
  await expect.poll(async () => (await saved()).terminal.scrollback).toBe(0);
  await expect(dialog.locator('.font-sample')).toHaveCSS('font-size', '21px');
  assert.match(await dialog.locator('.font-sample').evaluate(e => e.style.fontFamily), /^"Bartizan Rig Mono", /);
  await closeSettings(page);
  await page.reload();
  dialog = await openSettings(page);
  await expect(mode('light')).toBeChecked();
  await section('Terminal');
  await expect(mode('match')).toBeChecked();
  await expect(fontChoice()).toHaveText('Custom');
  await expect(family()).toHaveValue('Bartizan Rig Mono');
  await expect(size()).toHaveValue('21');
  await closeSettings(page);

  ({ page, state } = await start());
  assert.equal(await themeSource(), 'light');
  assert.deepEqual((await state()).settings, { ...defaults, ui: { ...defaults.ui, color_mode: 'light' }, terminal: { ...defaults.terminal, scrollback: 0, color_mode: 'match', font: 'Bartizan Rig Mono', font_size: 21 } });
  await expect(page.locator('.rail')).toHaveCSS('background-color', railBackground.light);
  await chooseAppearance(app, 'system');
  await expect.poll(themeSource).toBe('system');
  const systemDark = await app.application.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(systemDark);
  await expect.poll(async () => (await saved())?.ui?.color_mode).toBe('system');
  for (const mode of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: mode });
    await colorScheme(mode);
  }
  await page.emulateMedia({ colorScheme: null });
  console.log('Settings survive a renderer reload and a restart; System follows the native appearance and media changes.');

  ({ page, state } = await start());
  assert.equal(await themeSource(), 'system');
  const validSource = await readFile(config, 'utf8');
  await rm(config);
  await mkdir(config);
  dialog = await openSettings(page);
  await expect(mode('system')).toBeChecked();
  await mode('light').click();
  await expect(dialog.getByRole('alert')).toHaveText(failure);
  await expect(mode('system')).toBeChecked();
  assert.equal(await themeSource(), 'system');
  // Closing the dialog confirms the typed size, so its failure arrives as the dialog goes.
  await section('Terminal');
  await size().focus();
  await dialog.page().keyboard.press('Control+a');
  await dialog.page().keyboard.type('14');
  await dialog.page().keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-sonner-toaster]')).toContainText(failure);
  assert.equal((await state()).settings.terminal.font_size, 21);
  await rm(config, { recursive: true });
  await writeFile(config, validSource);
  dialog = await openSettings(page);
  await expect(dialog.getByRole('alert')).toBeHidden();
  await section('Terminal');
  await expect(size()).toHaveValue('21');
  await section('Appearance');
  await mode('dark').click();
  await expect.poll(async () => (await saved())?.ui?.color_mode).toBe('dark');
  await expect(dialog.getByRole('alert')).toBeHidden();
  await section('Terminal');
  await expect(family()).toHaveValue('Bartizan Rig Mono');
  await closeSettings(page);
  console.log('A failed save is reported in the dialog, or as a toast once the dialog has closed, and leaves the settings unchanged.');

  await writeFile(config, 'ui: [\n');
  await assert.rejects(app.api('reloadConfig'), /Invalid YAML/);
  await app.api('settings', { ui: { color_mode: 'light' } });
  assert.equal((await saved()).terminal.font_size, 21);
  assert.equal((await state()).settings.terminal.font_size, 21);

  await writeFile(config, 'ui: [\n');
  ({ page, state } = await start(true));
  assert.equal(await themeSource(), 'system');
  await page.getByRole('button', { name: 'Errors', exact: true }).click();
  const dialogs = await app.modal();
  await expect(dialogs.locator('.error-current')).toContainText('Invalid YAML');
  await dialogs.keyboard.press('Escape');
  assert.deepEqual((await state()).settings, defaults);
  dialog = await openSettings(page);
  await expect(mode('system')).toBeChecked();
  await closeSettings(page);
  assert.deepEqual(app.errors, []);
  await app.api('settings', { ui: { color_mode: 'dark' } });
  assert.deepEqual({ ...await saved() }, { ui: { color_mode: 'dark' } });
  console.log('A malformed configuration is a current error and the default settings apply.');
});
