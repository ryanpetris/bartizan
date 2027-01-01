import { app, BrowserWindow, WebContentsView, Menu, ipcMain, dialog, nativeTheme, clipboard, type IpcMainInvokeEvent, type IpcMainEvent } from 'electron';
import { hash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { configurationDirectory } from './config';
import { createBackend } from '../backend/app';
import { serve } from './serve';
import { dispatch, type Request } from '../transport';
import { graphicsLog, observeGraphics } from './graphics';
import { applicationMenu } from './application-menu';
import { Browsers } from './browser';
import { BrowserWindowController } from './browser-window';
import { LinkMenus, externalBrowserAvailable, linkURL } from './link-menu';
import { Popouts } from './popouts';
import { Overlays } from './overlays';
import { Menus } from './menus';
import { themes, type ThemeId } from '../themes';
import { applications, browserActions, overlayNames, type ApplicationId, type PageShortcut, type FullscreenMode, type Event } from '../shared';

const args = process.argv.slice(process.defaultApp ? 2 : 1);
if (args[0] === 'serve') {
  serve(args.slice(1), app.getPath('userData'));
} else {
if (process.env.ELECTRON_DISABLE_SANDBOX || ['no-sandbox', 'disable-seccomp-filter-sandbox', 'disable-namespace-sandbox', 'disable-setuid-sandbox', 'single-process', 'no-zygote'].some(flag => app.commandLine.hasSwitch(flag))) {
  console.error('Bartizan requires Chromium sandboxing');
  app.exit(1);
}
app.enableSandbox();
const directory = resolve(process.env.BARTIZAN_DATA_DIR || app.getPath('userData'));
let onInstance = () => {};
let closing: Promise<void> | undefined, exiting = false;
app.on('second-instance', () => onInstance());
const profile = `electron-${hash('sha256', directory)}`;
function useElectronDirectory(root: string | undefined) {
  const home = app.getPath('home');
  const path = process.platform === 'darwin'
    ? join(home, 'Library', 'Caches', 'app.bartizan.desktop', profile)
    : join(root && isAbsolute(root) ? root : join(home, '.cache'), 'bartizan', profile);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  app.setPath('userData', path);
}
// Electron takes its lock in userData. Keep it independent of the launcher's cache root.
useElectronDirectory(process.env.XDG_RUNTIME_DIR);
// A graceful quit lets Chromium initialize a profile in the lock directory.
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  useElectronDirectory(process.env.XDG_CACHE_HOME);
  app.commandLine.appendSwitch('disable-http-cache');
  app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
  void app.whenReady().then(openWindow).catch(error => {
    dialog.showErrorBox('Startup failed', String(error));
    app.exit(1);
  });
}
async function openWindow() {
  observeGraphics();
  Menu.setApplicationMenu(null);
  let config: string;
  try { config = configurationDirectory(args, process.cwd(), directory); }
  catch (error) { console.error(String(error)); app.exit(1); return; }
  let theme: ThemeId = 'rail';
  // The native window controls follow the theme's title bar and the appearance.
  const titleBarOverlay = (modal = false) => {
    const { height, dark, light } = themes[theme].controls;
    const { color, symbolColor, modalSymbolColor } = nativeTheme.shouldUseDarkColors ? dark : light;
    // Let the header backdrop show through the native button strip.
    return { height, color: modal ? '#00000000' : color, symbolColor: modal ? modalSymbolColor : symbolColor };
  };
  // Remote programs wait for terminals to process their output, so the page keeps its pace while the window is hidden.
  const window = new BrowserWindow({ show: false, width: 1250, height: 820, minWidth: 800, minHeight: 500, title: 'Bartizan', titleBarStyle: 'hidden', titleBarOverlay: process.platform === 'darwin' ? true : titleBarOverlay(), webPreferences: { partition: 'bartizan', preload: join(__dirname, '../preload/preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  const overlays = new Overlays(window, updateTitleBar);
  function updateTitleBar() {
    if (process.platform === 'darwin' || window.isDestroyed()) return;
    window.setTitleBarOverlay(titleBarOverlay(overlays.holdsModal()));
    for (const child of popouts.windows.values()) child.window.setTitleBarOverlay(titleBarOverlay(child.overlays.holdsModal()));
  }
  nativeTheme.on('updated', updateTitleBar);
  window.once('closed', () => nativeTheme.off('updated', updateTitleBar));
  window.setMenuBarVisibility(false);
  const html = join(__dirname, '../renderer/index.html');
  const developmentURL = import.meta.env.DEV && process.env.ELECTRON_RENDERER_URL;
  const origin = developmentURL ? new URL(developmentURL).href : pathToFileURL(html).href;
  window.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) => contents === window.webContents && permission === 'local-fonts' && details.isMainFrame && details.requestingUrl === origin);
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => callback(contents === window.webContents && permission === 'local-fonts' && details.isMainFrame && details.requestingUrl === origin));
  const send = (event: Event) => { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('event', event); };
  const popouts = new Popouts(overlays, send, titleBarOverlay, updateTitleBar);
  let fullscreen: FullscreenMode = false;
  // With background throttling disabled, document.hidden stays false in a minimized window.
  const windowVisibility = () => send({ type: 'window-visibility', visible: window.isVisible() && !window.isMinimized() });
  window.on('hide', windowVisibility).on('show', windowVisibility).on('minimize', windowVisibility).on('restore', windowVisibility);
  const fullscreenChanged = () => send({ type: 'fullscreen', mode: fullscreen });
  window.on('enter-full-screen', () => { fullscreen ||= 'window'; fullscreenChanged(); });
  window.on('leave-full-screen', () => { fullscreen = false; fullscreenChanged(); });
  const reveal = () => { if (window.isMinimized()) window.restore(); window.focus(); };
  const focusedPopout = () => [...popouts.windows].find(([, child]) => child.window.isFocused())?.[0];
  const activated = new WeakMap<BrowserWindow, number>();
  const noteFocus = (_event: Electron.Event, host: BrowserWindow) => activated.set(host, performance.now());
  app.on('browser-window-focus', noteFocus);
  window.once('closed', () => app.off('browser-window-focus', noteFocus));
  let clearAttention: (() => void) | undefined;
  window.on('focus', () => {
    clearAttention?.();
    clearAttention = undefined;
  });
  const trusted = (event: IpcMainInvokeEvent | IpcMainEvent) => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === origin;
  const starting = createBackend({
    config,
    capabilities: { embeddedBrowser: true, localFiles: true, externalBrowser: externalBrowserAvailable(), vnc: true }, send,
    appearance(value) { theme = value.ui.theme; nativeTheme.themeSource = value.ui.color_mode; updateTitleBar(); },
    extend({ connections, handle, serialize, terminalConnection, reportError }) {
  const browsers = new BrowserWindowController();
  // Each question settles with the user's answer. It settles unanswered if withdrawn, if the renderer navigates or
  // exits, or if the window closes.
  const questions = new Map<string, { settle: (proceed?: boolean) => void; forget: () => void }>();
  const settleQuestion = (id: string, proceed?: boolean) => {
    const question = questions.get(id);
    questions.delete(id);
    question?.forget();
    question?.settle(proceed);
    return Boolean(question);
  };
  const declineQuestions = () => { for (const id of [...questions.keys()]) settleQuestion(id); };
  browsers.ask = (question, signal) => new Promise(settle => {
    if (signal.aborted || window.isDestroyed() || window.webContents.isCrashed()) { settle(undefined); return; }
    const id = randomUUID(), withdraw = () => { if (settleQuestion(id)) send({ type: 'question-withdrawn', id }); };
    questions.set(id, { settle, forget: () => signal.removeEventListener('abort', withdraw) });
    signal.addEventListener('abort', withdraw, { once: true });
    send({ type: 'question', id, question });
  });
  handle('answer-question', (id: unknown, proceed: unknown) => { settleQuestion(z.string().parse(id), z.boolean().parse(proceed)); });
  window.once('closed', declineQuestions);
  window.on('resize', () => browsers.entries.get(browsers.display.visible ?? '')?.render());
  window.on('leave-full-screen', () => {
    for (const tab of browsers.tabs.values()) if (tab.window === window) tab.leaveFullscreen();
    browsers.entries.get(browsers.display.visible ?? '')?.render();
  });
  const applicationOwner = (id: string) => {
    const application = browsers.owner(id).application;
    if (!application) throw new Error('Application is closed');
    return application;
  };
  handle('new-application', (id: unknown, application: unknown) => serialize(async () => {
    const connection = connections.get(z.string().parse(id));
    if (!connection) throw new Error('Unknown connection');
    return connection.open(undefined, 'new', false, z.enum(Object.keys(applications) as ApplicationId[]).parse(application));
  }));
  handle('retry-application', (id: unknown) => applicationOwner(z.string().parse(id)).retry());
  handle('respond-application', (id: unknown, consentId: unknown, accepted: unknown) => applicationOwner(z.string().parse(id)).respond(z.string().parse(consentId), z.boolean().parse(accepted)));
  const menus = new Menus(window, overlays, send, focusedPopout);
  // Input in the application decides where the keyboard goes ahead of a tab whose selection is still on its way.
  const forgetFocus = () => { for (const entry of browsers.entries.values()) entry.focusing = undefined; };
  window.webContents.on('before-input-event', (_event, input) => { if (input.type === 'keyDown') forgetFocus(); });
  window.webContents.on('before-mouse-event', (_event, input) => { if (input.type === 'mouseDown') forgetFocus(); });
  // A menu's accelerators receive only the keys that a page, or the application's own page, leaves alone.
  const pageShortcut = (name: PageShortcut) => {
    // A dialog or menu open over the page keeps the page's keys from it.
    const active = popouts.windows.get(focusedPopout() ?? '')?.overlays ?? overlays;
    if (active.holdsModal() || overlays.visible('popup')) return;
    const target = browsers.target();
    if (target) browsers.pageShortcut(name, target).catch(error => reportError('browser', String(error), target.connectionId));
  };
  const setFullscreen = (mode: FullscreenMode) => {
    fullscreen = mode;
    if (fullscreen === 'window') for (const tab of browsers.tabs.values()) if (tab.window === window) tab.leaveFullscreen();
    window.setFullScreen(fullscreen !== false);
    fullscreenChanged();
    if (fullscreen === 'content') {
      const target = browsers.target(), tab = target && browsers.tabs.get(target.tabId);
      if (tab?.view.getVisible()) tab.view.webContents.focus();
    }
  };
  const toggleFullscreen = (host = BrowserWindow.getFocusedWindow() ?? window) => {
    if (host === window) setFullscreen(window.isFullScreen() ? false : 'content');
    else host.setFullScreen(!host.isFullScreen());
  };
  const observeFullscreenKey = (contents: Electron.WebContents) => {
    const owner = () => BrowserWindow.fromWebContents(contents) ?? [window, ...Array.from(popouts.windows.values(), child => child.window)]
      .find(host => host.contentView.children.some(view => view instanceof WebContentsView && view.webContents === contents));
    const matches = (input: Electron.Input) => input.key === 'F11' && !input.control && !input.alt && !input.meta && !input.shift;
    contents.on('before-input-event', (event, input) => {
      if (!matches(input)) return;
      const host = owner();
      if (!host) return;
      event.preventDefault();
      if (input.type === 'keyDown' && !input.isAutoRepeat) toggleFullscreen(host);
    });
    // Keyboard capture can bypass before-input-event and deliver keys directly to the page.
    contents.on('input-event', (_event, event) => {
      if (event.type !== 'rawKeyDown' && event.type !== 'keyDown') return;
      // Electron supplies keyboard fields here, but types this event as InputEvent.
      const input = event as Electron.InputEvent & Omit<Electron.Input, 'type'>;
      if (matches(input) && !input.isAutoRepeat) { const host = owner(); if (host) toggleFullscreen(host); }
    });
  };
  const created = (_event: Electron.Event, contents: Electron.WebContents) => { observeFullscreenKey(contents); menus.observe(contents); };
  observeFullscreenKey(window.webContents);
  menus.observe(window.webContents);
  app.on('web-contents-created', created);
  window.once('closed', () => app.off('web-contents-created', created));
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu(process.platform === 'darwin', pageShortcut, () => {
    if (!overlays.holdsModal() && !overlays.visible('popup')) send({ type: 'open-settings' });
  }, () => toggleFullscreen())));
  const linkMenus = new LinkMenus(menus, connections, browsers, serialize, id => { if (focusedPopout()) reveal(); send({ type: 'select-browser', id }); }, (message, id, label) => reportError('link', message, id, label));
  // Text fields of the application and its dialogs have a menu of their own; the address field's names the page it shows.
  // A terminal's input is a text field too, but the terminal has its own handling of the mouse.
  const fieldMenu = (contents: Electron.WebContents) => contents.on('context-menu', (_event, params) => {
    if (!params.isEditable) return;
    const field: Promise<unknown> = contents === window.webContents || BrowserWindow.fromWebContents(contents)?.webContents === contents
      ? contents.executeJavaScript('(() => { const field = document.activeElement; return field?.closest(".xterm") ? "terminal" : field?.matches("input.address") ? { url: field.dataset.url ?? "" } : "field"; })()')
      : Promise.resolve('field');
    void field.then(kind => {
      if (kind === 'terminal') return;
      const address = typeof kind === 'object' && kind && 'url' in kind && typeof kind.url === 'string' ? kind.url : undefined;
      const tabId = [...popouts.windows.values()].find(child => child.window.webContents === contents)?.tab?.info.id;
      return linkMenus.field(contents, params, address === undefined ? undefined : { url: address, go: text => send({ type: 'paste-and-go', text, tabId }) });
    }).catch(() => {});
  });
  overlays.created = fieldMenu;
  fieldMenu(window.webContents);
  const point = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
  handle('link-menu', (id: unknown, url: unknown, at: unknown) => linkMenus.show((BrowserWindow.getFocusedWindow() ?? window).webContents, terminalConnection(id), z.union([z.string(), z.array(z.string()).max(64)]).parse(url), point.parse(at)));
  handle('menu-chosen', (id: unknown, item: unknown) => menus.choose(z.number().int().parse(id), z.number().int().nullable().parse(item)));
  handle('open-link', (id: unknown, url: unknown) => linkMenus.open(terminalConnection(id), linkURL(z.string().parse(url)), undefined, `terminal:${id}`));
  handle('order-items', (id, keys) => {
    const parsed = z.array(z.string()).safeParse(keys), browsers = typeof id === 'string' ? connections.get(id) : undefined;
    if (parsed.success && browsers) browsers.order = parsed.data;
  });
  handle('certificate-answer', (id: unknown, allow: unknown) => browsers.answerCertificate(z.string().uuid().parse(id), z.boolean().parse(allow)));
  handle('set-fullscreen', (mode: unknown) => setFullscreen(z.union([z.literal(false), z.enum(['window', 'content'])]).parse(mode)));
  handle('copy', (text: unknown) => clipboard.writeText(z.string().parse(text)));
  handle('read-clipboard', () => clipboard.readText());
  // A click that brings the window to the front also reaches the page, which learns of it from here. A window that is not
  // in front yet is taken to be coming there, as where it learns of its activation after the click.
  handle('activated-within', (milliseconds: unknown, key) => {
    const host = typeof key === 'string' ? popouts.windows.get(key)?.window : window;
    return !host?.isFocused() || performance.now() - (activated.get(host) ?? -Infinity) <= z.number().nonnegative().parse(milliseconds);
  });
  handle('new-browser', (id: unknown) => serialize(async () => {
    const connection = connections.get(z.string().parse(id));
    if (!connection) throw new Error('Connection is not connected');
    return connection.open(undefined, 'new');
  }));
  handle('new-browser-tab', (id: unknown, session: unknown) => serialize(async () => {
    const connection = connections.get(z.string().parse(id));
    if (!connection) throw new Error('Connection is not connected');
    return connection.open(undefined, z.string().optional().parse(session), true);
  }));
  handle('rename-browser', (id: unknown, name: unknown) => browsers.rename(z.string().parse(id), z.string().regex(/^[^\x00-\x1f\x7f]*$/, 'Control characters are not allowed').parse(name)));
  handle('browser', async (id: unknown, action: unknown, tab: unknown, url: unknown) => {
    const workspaceId = z.string().parse(id);
    const operation = z.enum(browserActions).parse(action);
    let tabId = z.string().optional().parse(tab);
    // Focus, developer tools, sound, zoom and printing leave connections and sessions as they are, so they do not wait their turn.
    if (['focus', 'devtools', 'mute', 'zoom-in', 'zoom-out', 'zoom-reset', 'print', 'pdf', 'screenshot', 'external'].includes(operation)) return browsers.action(workspaceId, operation, tabId);
    // A page may ask before it is closed, and the user's answer does not hold up other work.
    if (operation === 'close') {
      tabId ??= browsers.entries.get(workspaceId)?.info.activeTab;
      if (!await browsers.leave(workspaceId, tabId)) return;
    }
    return serialize(async () => {
      const entry = browsers.entries.get(workspaceId);
      if (!entry && (operation === 'close' || operation === 'close-workspace')) return;
      if (!entry) throw new Error('Browser is closed');
      await browsers.action(workspaceId, operation, tabId, z.string().optional().parse(url), true);
    });
  });
  const findSchema = z.strictObject({ text: z.string(), forward: z.boolean(), next: z.boolean() }).nullable();
  handle('find', (id: unknown, tab: unknown, request: unknown) => browsers.find(z.string().parse(id), z.string().parse(tab), findSchema.parse(request)));
  handle('save-download', (workspace: unknown, id: unknown, destination: unknown) =>
    browsers.owner(z.string().parse(workspace)).saveDownload(z.string().parse(id),
      z.object({ remote: z.boolean(), path: z.string(), replace: z.boolean() }).parse(destination)));
  const dimension = z.number().int().nonnegative();
  const boundsSchema = z.object({ x: dimension, y: dimension, width: dimension, height: dimension }).refine(bounds =>
    Object.values(bounds).every(value => Math.round(value * window.webContents.getZoomFactor()) <= 0x7fffffff));
  handle('popout', (key, action, tabId) => {
    if (typeof key !== 'string') return;
    const child = popouts.windows.get(key);
    if (!child) return;
    const host = child.window;
    switch (action) {
      case 'show':
        if (typeof tabId === 'string') {
          child.tab = browsers.tabs.get(tabId);
          child.tab?.moveTo(host);
        }
        host.show();
        break;
      case 'focus-main': reveal(); break;
      case 'focus':
        if (host.isMinimized()) host.restore();
        host.focus();
        break;
      case 'fullscreen': host.setFullScreen(!host.isFullScreen()); break;
      case 'return':
        if (host.isFocused()) reveal();
        popouts.close(key);
        break;
    }
  });
  handle('show-browser', (id, bounds, tools, key) => {
    const parsed = boundsSchema.optional().safeParse(bounds), parsedTools = boundsSchema.optional().safeParse(tools);
    if (!parsed.success || !parsedTools.success || (id !== null && typeof id !== 'string')) return;
    if (typeof key === 'string') popouts.windows.get(key)?.tab?.place(id ? parsed.data : undefined, parsedTools.data);
    else browsers.show(id, parsed.data, parsedTools.data);
  });
  handle('overlay', (name, bounds, key) => {
    const parsedName = z.enum(overlayNames).safeParse(name), parsed = boundsSchema.nullable().safeParse(bounds);
    if (!parsedName.success || !parsed.success) return;
    const child = typeof key === 'string' ? popouts.windows.get(key) : undefined;
    if (name === 'popup' || name === 'tooltip') {
      const host = child?.window ?? window;
      overlays.show(name, parsed.data, host);
    } else if (typeof key === 'string') child?.overlays.show(parsedName.data, parsed.data);
    else {
      if (name === 'modal' && parsed.data && !overlays.holdsModal() && focusedPopout()) reveal();
      overlays.show(parsedName.data, parsed.data);
    }
  });
  window.webContents.on('will-navigate', event => { if (!developmentURL || event.url !== origin) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(details => {
    const { features, url, frameName } = details;
    if (url === 'about:blank' && !frameName && /^popout-[a-f0-9-]+$/.test(features) && !popouts.windows.has(features))
      return popouts.open(features);
    const match = /^(popout-[a-f0-9-]+)-(overlay-(?:suggestions|status|modal))$/.exec(features);
    if (match) return popouts.windows.get(match[1])?.overlays.open({ ...details, features: match[2] }) ?? { action: 'deny' };
    return overlays.open(details);
  });
  const recoveries: number[] = [];
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  window.webContents.on('did-navigate', () => { browsers.show(null); popouts.closeAll(); overlays.close(); declineQuestions(); });
  window.webContents.on('render-process-gone', (_event, details) => {
    graphicsLog('renderer-process-gone', { reason: details.reason, exitCode: details.exitCode });
    declineQuestions();
    if (window.isDestroyed()) return;
    browsers.show(null); popouts.closeAll(); overlays.close(); browsers.forgetFavicons();
    if (!['crashed', 'killed', 'oom', 'abnormal-exit'].includes(details.reason)) return;
    const now = Date.now();
    while (recoveries.length && now - recoveries[0]! >= 30000) recoveries.shift();
    if (recoveries.length >= 3) return;
    const delay = recoveries.length ? 1000 : 0;
    recoveries.push(now);
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(() => { if (!window.isDestroyed()) window.webContents.reload(); }, delay);
  });
  // Closing the window while a connection is live asks the renderer to confirm, unless the application is quitting. A crashed
  // renderer, or one that has left the question unacknowledged for two seconds, lets the window close.
  let quitting = false, confirmed = false, asked = 0;
  app.once('before-quit', () => { quitting = true; });
  handle('asking-to-quit', () => { asked = 0; });
  handle('quit', () => { confirmed = true; window.close(); });
  window.on('close', event => {
    const unanswered = asked && performance.now() - asked >= 2000;
    if (!quitting && !confirmed && !unanswered && !window.webContents.isCrashed() && [...connections.values()].some(e => e.info.status !== 'closed')) {
      event.preventDefault();
      asked ||= performance.now();
      reveal();
      send({ type: 'confirm-quit' });
      return;
    }
    popouts.closeAll();
    clearTimeout(recoveryTimer); closing = starting.then(backend => backend.close());
  });
  return {
    create(info, request, changed) {
      const owned = new Browsers(info, request, changed, browsers, window, (id, action, tabId) => send({ type: 'browser-shortcut', id, action, tabId }), send);
      owned.added = () => overlays.raise();
      owned.openPopup = (id, url, from) => linkMenus.open(id, url, undefined, `session:${from}`);
      owned.openExternal = (id, url) => linkMenus.external(id, url);
      owned.pageMenu = (id, tabId, params) => { try { linkMenus.page(id, tabId, params); } catch {} };
      return owned;
    },
    state: () => ({ workspaces: [...browsers.entries.values()].map(e => e.info), challenges: browsers.challenges }),
    answer: (id, value) => browsers.answerAuthentication(id, value),
    replay: () => browsers.replay(),
    close: () => overlays.close(),
  };
    },
  });
  const [backend] = await Promise.all([starting, developmentURL ? window.loadURL(origin) : window.loadFile(html)]);
  const { configError } = backend.state();
  if (configError) {
    const { response } = await dialog.showMessageBox({
      type: 'warning', title: 'Configuration failed to load', message: 'Configuration failed to load',
      detail: 'Bartizan could not load the following configuration files:\n\n' + configError +
        '\n\nIf you continue, saving changes may overwrite the affected files.',
      buttons: ['Quit', 'Continue'], defaultId: 0, cancelId: 0,
    });
    if (response === 0) { window.close(); return; }
  }
  const graphicsSchema = z.strictObject({ event: z.enum(['started', 'lost', 'restored', 'fallback']), backend: z.string().max(256).optional() });
  ipcMain.handle('request', (event, request: Request) => {
    if (!trusted(event)) throw new Error('Untrusted caller');
    return dispatch(request, (method, args) => {
      if (method === 'graphics') {
        const value = graphicsSchema.parse(args[0]);
        graphicsLog(`terminal-${value.event}`, value.backend ? { renderer: value.backend } : {});
        return undefined;
      }
      return backend.request(method, args);
    });
  });
  ipcMain.handle('vnc-read', (event, connectionId, id, attempt) => {
    if (!trusted(event)) throw new Error('Untrusted caller');
    return backend.readVnc(connectionId, id, attempt);
  });
  ipcMain.handle('vnc-write', (event, connectionId, id, attempt, data) => {
    if (!trusted(event)) throw new Error('Untrusted caller');
    return backend.writeVnc(connectionId, id, attempt, data);
  });
  ipcMain.on('request-attention', event => {
    if (!trusted(event) || window.isFocused() || clearAttention) return;
    const dock = app.dock;
    if (dock) {
      const request = dock.bounce('informational');
      if (request !== -1) clearAttention = () => dock.cancelBounce(request);
    } else {
      window.flashFrame(true);
      clearAttention = () => window.flashFrame(false);
    }
  });
  // A page that has gone, or been replaced and is still loading, holds no terminal back; once loaded it attaches.
  window.webContents.on('render-process-gone', () => backend.detach());
  window.webContents.on('did-navigate', () => backend.detach());
  const attach = () => { void backend.attach().then(fullscreenChanged).catch(console.error); };
  window.webContents.on('did-finish-load', attach);
  window.webContents.ipc.once('interface-ready', event => {
    if (!trusted(event)) return;
    window.show();
    onInstance = () => { if (!window.isDestroyed()) reveal(); };
  });
  attach();
}
app.on('window-all-closed', () => app.quit());
// Quitting waits a few seconds at most for SSH and browser sessions to close.
app.on('will-quit', event => {
  if (!closing) return;
  event.preventDefault();
  if (exiting) return;
  exiting = true;
  app.releaseSingleInstanceLock();
  void Promise.race([closing.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))]).then(() => app.exit());
});
app.on('select-client-certificate', (event, _contents, _url, _certificates, callback) => { event.preventDefault(); callback(); });
}
