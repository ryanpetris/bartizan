import { BrowserWindow, type WindowOpenHandlerResponse } from 'electron';
import { Overlays } from './overlays';
import type { Event } from '../shared';
import type { BrowserTabController } from './browser-tab';

export class Popouts {
  readonly windows = new Map<string, { window: BrowserWindow; overlays: Overlays; tab?: BrowserTabController }>();

  constructor(private shared: Overlays, private send: (event: Event) => void, private controls: () => Electron.TitleBarOverlay,
    private updateTitleBar: () => void) {}

  open(key: string): WindowOpenHandlerResponse {
    return {
      action: 'allow',
      createWindow: options => {
        const child = new BrowserWindow({
          ...options, show: false, width: 960, height: 680, titleBarStyle: 'hidden',
          titleBarOverlay: process.platform === 'darwin' ? true : this.controls(),
          webPreferences: { ...options.webPreferences, preload: undefined, sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        const overlays = new Overlays(child, this.updateTitleBar);
        overlays.created = this.shared.created;
        this.windows.set(key, { window: child, overlays });
        this.shared.created?.(child.webContents);
        child.setMenuBarVisibility(false);
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        child.webContents.on('will-navigate', event => event.preventDefault());
        const visibility = () => this.send({ type: 'window-visibility', key, visible: child.isVisible() && !child.isMinimized() });
        child.on('hide', visibility).on('show', visibility).on('minimize', visibility).on('restore', visibility);
        child.on('enter-full-screen', () => this.send({ type: 'popout-fullscreen', key, fullscreen: true }));
        child.on('leave-full-screen', () => {
          this.windows.get(key)?.tab?.leaveFullscreen();
          this.send({ type: 'popout-fullscreen', key, fullscreen: false });
        });
        // The renderer moves live terminal and desktop elements back before the document goes away.
        child.on('close', event => {
          event.preventDefault();
          this.send({ type: 'popout-return', key });
        });
        return child.webContents;
      },
    };
  }

  close(key: string) {
    const child = this.windows.get(key);
    if (!child) return;
    this.windows.delete(key);
    this.shared.release(child.window);
    child.overlays.close();
    child.tab?.moveTo();
    child.window.destroy();
  }

  closeAll() {
    for (const key of this.windows.keys()) this.close(key);
  }
}
