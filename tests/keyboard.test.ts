import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceleratorLabel, browserShortcut, formatBytes, pageShortcuts, shortcutKey, shortcutLabel, stepZoom, type KeyPress } from '../src/shared';
import { applicationMenu } from '../src/main/application-menu';
import { createClient } from '../src/client';

test('shortcuts retain Latin layout meanings and fall back to physical keys on non-Latin layouts', () => {
  assert.equal(shortcutKey({ key: 'д', code: 'KeyL' }), 'l');
  assert.equal(shortcutKey({ key: 'Т', code: 'KeyN' }), 'n');
  assert.equal(shortcutKey({ key: 'и', code: 'KeyB' }), 'b');
  assert.equal(shortcutKey({ key: 'a', code: 'KeyQ' }), 'a');
  assert.equal(shortcutKey({ key: 'N', code: 'KeyN' }), 'n');
  assert.equal(shortcutKey({ key: ' ', code: 'Space' }), ' ');
  assert.equal(shortcutKey({ key: 'ArrowLeft', code: 'ArrowLeft' }), 'arrowleft');
});

test('the application takes its own shortcuts before a page and leaves the rest to the page', () => {
  const press = (key: string, modifiers: Partial<KeyPress> = {}, code = '') => browserShortcut({ key, code, control: false, meta: false, alt: false, shift: false, ...modifiers });
  assert.equal(press('F12'), 'devtools');
  assert.equal(press('F12', { shift: true }), undefined);
  assert.equal(press('I', { control: true, shift: true }), 'devtools');
  assert.equal(press('i', { meta: true, alt: true }), 'devtools');
  assert.equal(press('Dead', { meta: true, alt: true }, 'KeyI'), 'devtools');
  assert.equal(press('Dead', { alt: true }, 'KeyI'), undefined);
  assert.equal(press('Dead', { meta: true, alt: true, isComposing: true }, 'KeyI'), undefined);
  assert.equal(press('l', { control: true }), 'focus-address');
  assert.equal(press('д', { control: true }, 'KeyL'), 'focus-address');
  assert.equal(press('L', { control: true, shift: true }), undefined);
  assert.equal(press('N', { control: true, shift: true }), 'new-connection');
  assert.equal(press('n', { control: true }), undefined);
  for (const key of ['f', 'r', 'p', '=', '-', '0']) assert.equal(press(key, { control: true }), undefined);
  assert.equal(press('R', { control: true, shift: true }), undefined);
  assert.equal(press('F5'), undefined);
  assert.equal(press('t', { control: true }), 'new-tab');
  assert.equal(press('t', { meta: true }), 'new-tab');
  assert.equal(press('T', { control: true, shift: true }), 'reopen-tab');
  assert.equal(press('w', { control: true }), 'close-tab');
  assert.equal(press('W', { control: true, shift: true }), undefined);
  assert.equal(press('w', { control: true, alt: true }), undefined);
  assert.equal(press('Tab', { control: true }), 'next-tab');
  assert.equal(press('Tab', { control: true, shift: true }), 'previous-tab');
  assert.equal(press('PageDown', { control: true }), 'next-tab');
  assert.equal(press('PageUp', { control: true }), 'previous-tab');
  assert.equal(press('PageDown', { control: true, shift: true }), undefined);
  assert.equal(press('Tab', { meta: true }), undefined);
  assert.equal(press('Tab'), undefined);
  assert.equal(press('ArrowLeft', { alt: true }), undefined);
  assert.equal(press(',', { control: true }), 'settings');
  assert.equal(press(',', { meta: true }), 'settings');
  assert.equal(press(',', { control: true, shift: true }), undefined);
  assert.equal(press(',', { control: true, isComposing: true }), undefined);
  assert.equal(press('Process', { control: true, alt: true }, 'Digit2'), undefined);
  for (let digit = 1; digit <= 9; digit++) assert.equal(press(String(digit), { control: true, alt: true }), digit);
  assert.equal(press('¡', { control: true, alt: true }, 'Digit1'), 1);
  assert.equal(press('0', { control: true, alt: true }, 'Digit0'), undefined);
  assert.equal(press('1', { control: true }), undefined);
  assert.equal(press('1', { control: true, alt: true, shift: true }), undefined);
});

test('every page shortcut has an accelerator, and none is shared', () => {
  const accelerators = Object.values(pageShortcuts).flat();
  assert.ok(Object.values(pageShortcuts).every(list => list.length > 0));
  assert.equal(new Set(accelerators).size, accelerators.length);
});

test('zoom steps through its levels and stops at the ends', () => {
  assert.equal(stepZoom(100, 'in'), 110);
  assert.equal(stepZoom(100, 'out'), 90);
  assert.equal(stepZoom(105, 'in'), 110);
  assert.equal(stepZoom(105, 'out'), 100);
  assert.equal(stepZoom(500, 'in'), 500);
  assert.equal(stepZoom(25, 'out'), 25);
});

test('byte sizes use the largest unit that fits', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(15_300_000), '15 MB');
  assert.equal(formatBytes(2_500_000_000), '2.5 GB');
});

test('menus show a page shortcut in the platform\'s notation', () => {
  assert.equal(shortcutLabel('find', false), 'Ctrl+F');
  assert.equal(shortcutLabel('find', true), '⌘F');
  assert.equal(shortcutLabel('back', false), 'Alt+Left');
  assert.equal(shortcutLabel('back', true), '⌘[');
  assert.equal(shortcutLabel('hard-reload', false), 'Ctrl+Shift+R');
  assert.equal(shortcutLabel('hard-reload', true), '⌘⇧R');
  assert.equal(shortcutLabel('zoom-in', false), 'Ctrl+=');
  assert.equal(acceleratorLabel('Ctrl+Alt+1', true), '⌃⌥1');
  assert.equal(acceleratorLabel('CmdOrCtrl+,', false), 'Ctrl+,');
});

test('macOS menus show one readable item per page command and keep hidden key aliases', () => {
  const openSettings = () => {};
  const menu = applicationMenu(true, () => {}, openSettings, () => {});
  const app = menu[0];
  assert.equal(app?.role, 'appMenu');
  assert.ok(Array.isArray(app.submenu));
  assert.deepEqual(app.submenu.flatMap(item => item.role ?? []), ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']);
  assert.deepEqual(app.submenu.find(item => item.label === 'Settings…'), { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings });
  assert.ok(menu.some(item => item.role === 'editMenu'));
  assert.ok(menu.some(item => item.role === 'windowMenu'));
  const page = menu.find(item => item.label === 'Page')?.submenu;
  assert.ok(Array.isArray(page));
  const visible = page.filter(item => item.visible);
  assert.deepEqual(visible.map(item => item.label), ['Back', 'Forward', 'Find in Page', 'Reload', 'Hard Reload', 'Print…', 'Zoom In', 'Zoom Out', 'Reset Zoom']);
  assert.equal(visible.find(item => item.label === 'Back')?.accelerator, 'Cmd+[');
  assert.deepEqual(page.map(item => item.accelerator), Object.values(pageShortcuts).flat());
  assert.ok(page.every(item => item.visible || item.acceleratorWorksWhenHidden !== false));
});

test('other desktop platforms keep their existing menu shortcuts', () => {
  const menu = applicationMenu(false, () => {}, () => {}, () => {});
  assert.deepEqual(menu.map(item => item.label), ['Page', 'View']);
  const page = menu[0]?.submenu;
  assert.ok(Array.isArray(page));
  assert.deepEqual(page.map(item => item.accelerator), Object.values(pageShortcuts).flat().filter(accelerator => !accelerator.startsWith('Cmd+')));
  assert.ok(page.every(item => item.visible));
});

test('attention uses only the optional desktop callback', () => {
  const transport = {
    request: async () => { throw new Error('Attention must not use the shared transport'); },
    onEvent: () => () => {},
  };
  assert.equal(createClient(transport).requestAttention(), undefined);
  let calls = 0;
  const client = createClient(transport, () => { calls++; });
  client.requestAttention();
  assert.equal(calls, 1);
});
