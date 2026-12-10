import type { MenuItemConstructorOptions } from 'electron';
import { pageAccelerator, pageShortcuts, type PageShortcut } from '../shared';

const labels: Record<PageShortcut, string> = {
  back: 'Back',
  forward: 'Forward',
  find: 'Find in Page',
  reload: 'Reload',
  'hard-reload': 'Hard Reload',
  print: 'Print…',
  'zoom-in': 'Zoom In',
  'zoom-out': 'Zoom Out',
  'zoom-reset': 'Reset Zoom',
};

export function applicationMenu(mac: boolean, pageShortcut: (name: PageShortcut) => void, openSettings: () => void, toggleFullscreen: () => void): MenuItemConstructorOptions[] {
  const menu: MenuItemConstructorOptions[] = mac ? [
    { role: 'appMenu', submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { role: 'editMenu' },
  ] : [];
  // Hidden aliases still use the native accelerator path, after the focused page.
  menu.push({ label: 'Page', submenu: (Object.keys(pageShortcuts) as PageShortcut[]).flatMap(name => pageShortcuts[name]
    .filter(accelerator => mac || !accelerator.startsWith('Cmd+'))
    .map(accelerator => ({
      label: mac ? labels[name] : name, accelerator, click: () => pageShortcut(name),
      visible: !mac || accelerator === pageAccelerator(name, mac),
    }))) });
  menu.push({ label: 'View', submenu: [{ label: 'Toggle Fullscreen', accelerator: 'F11', click: toggleFullscreen }] });
  if (mac) menu.push({ role: 'windowMenu' });
  return menu;
}
