import { app, session, type BrowserWindow, type WebContents, type WebContentsView, type DownloadItem, type Event } from 'electron';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { browserSessionName, pagePermitted, type Workspace, type BrowserChallenge, type SaveDestination, type PageShortcut } from '../shared';
import { Certificates } from './certificates';
import { BrowserTabController, type TabOptions } from './browser-tab';
import { webAddress } from './link-menu';
import type { Browsers } from './browser';
import type { ApplicationSession } from './application-session';

const stage = () => join(mkdtempSync(join(app.getPath('userData'), 'download-')), 'download');
const discard = (path: string) => rmSync(dirname(path), { recursive: true, force: true });
const rejectDownload = (event: Event) => event.preventDefault();
/** How many closed tabs a session can reopen. */
const reopenLimit = 25;
type PendingLogin = { info: BrowserChallenge; callbacks: ((username?: string, password?: string) => void)[] };
const credentialField = z.string().max(4096).regex(/^[^\0\r\n]*$/, 'Credentials must be a single line');
const browserCredentials = z.strictObject({ username: credentialField, password: credentialField });

type Download = { item?: DownloadItem; tab?: string; choosing: boolean; done: Promise<void> };

export class BrowserSession {
  readonly tabs = new Map<string, BrowserTabController>();
  readonly contents = new Map<number, BrowserTabController>();
  readonly session;
  readonly certificates;
  private readonly downloads = new Map<string, Download>();
  application?: ApplicationSession;
  /** The tab to give the keyboard once it is selected. */
  focusing?: string;
  port?: number;
  network = Promise.resolve();
  closed = false;
  private closing?: Promise<void>;
  /** An application's blank popups that wait for an address. */
  private readonly held = new Set<WebContents>();
  /** Addresses of closed tabs, the most recent last. */
  private closedTabs: string[] = [];
  private stopDownloads = () => {};
  private downloadWindow(tab?: string) {
    return (tab ? this.tabs.get(tab)?.window : undefined) ?? this.window;
  }
  hasDownloadDialog(host?: BrowserWindow) {
    return [...this.downloads.values()].some(download => download.choosing && (!host || this.downloadWindow(download.tab) === host));
  }
  get window() { return this.owner.window; }
  get display() { return this.owner.host.display; }
  get send() { return this.owner.send; }
  get shortcut() { return this.owner.shortcut; }
  get added() { return this.owner.added; }
  get pageMenu() { return this.owner.pageMenu; }
  get openPopup() { return this.owner.openPopup; }
  readonly changed = () => { this.application?.browserChanged(); this.owner.changed(); };
  constructor(readonly owner: Browsers, readonly info: Workspace) {
    this.session = session.fromPartition(`browser-${info.id}`, { cache: false });
    this.certificates = new Certificates(this.changed, this.muted, (id, pending) => { if (pending) owner.host.certificates.set(id, this); else owner.host.certificates.delete(id); });
    this.port = owner.port;
  }
  readonly logins = new Map<string, PendingLogin>();
  /** Tabs where the user cancelled a sign-in, certificate warning or save dialog; they show no new prompts until the user acts in them. */
  readonly muted = new Set<string>();
  get challenges(): BrowserChallenge[] { return [...this.logins.values()].map(login => login.info); }
  finishLogins(ids: string[], credentials?: { username: string; password: string }) {
    const callbacks: PendingLogin['callbacks'] = [];
    for (const id of ids) {
      const login = this.logins.get(id);
      if (!login) continue;
      this.logins.delete(id); this.owner.host.authentication.delete(id); callbacks.push(...login.callbacks);
    }
    for (const callback of callbacks) { try { if (credentials) callback(credentials.username, credentials.password); else callback(); } catch {} }
    if (callbacks.length) this.changed();
  }
  answerAuthentication(id: string, value: unknown): boolean {
    const login = this.logins.get(id);
    if (!login) return false;
    if (value === null) {
      this.muted.add(login.info.tabId);
      this.finishLogins(this.challenges.filter(challenge => challenge.tabId === login.info.tabId).map(challenge => challenge.id));
    } else this.finishLogins(this.challenges.filter(challenge => challenge.workspaceId === login.info.workspaceId && challenge.origin === login.info.origin && challenge.realm === login.info.realm && challenge.scheme === login.info.scheme).map(challenge => challenge.id), browserCredentials.parse(value));
    return true;
  }
  async start() {
    const ses = this.session, port = this.port;
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `socks5://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
    await ses.closeAllConnections();
    const allowCapture = (contents: Electron.WebContents | null, permission: string) => {
      const tab = contents && this.contents.get(contents.id);
      return Boolean(tab && tab.selected && tab.window.isFocused() && tab.view.getVisible() && pagePermitted(permission, Boolean(this.application)));
    };
    ses.setPermissionRequestHandler((contents, permission, callback) => {
      const allowed = allowCapture(contents, permission);
      if (allowed && permission === 'fullscreen') this.contents.get(contents.id)!.prepareFullscreen();
      callback(allowed);
    });
    ses.setPermissionCheckHandler((contents, permission) => allowCapture(contents, permission));
    const onDownload = (event: Event, item: DownloadItem, contents: Electron.WebContents | null) => {
      const tab = contents ? this.contents.get(contents.id)?.info.id : undefined;
      if (this.closed || !this.port || (tab && this.muted.has(tab)) || this.hasDownloadDialog(this.downloadWindow(tab))) {
        event.preventDefault(); return;
      }
      let path: string;
      try { path = stage(); } catch { event.preventDefault(); return; }
      item.setSavePath(path);
      item.pause();
      this.addDownload(path, basename(item.getFilename()), item.getTotalBytes(), item, tab);
    };
    ses.off('will-download', rejectDownload);
    ses.on('will-download', onDownload);
    this.stopDownloads = () => {
      ses.off('will-download', onDownload);
      ses.on('will-download', rejectDownload);
    };
  }
  sync() {
    const port = this.owner.info.status === 'connected' ? this.owner.port : undefined;
    if (this.port === port) return;
    this.port = port;
    if (port === undefined) {
      this.session.enableNetworkEmulation({ offline: true });
      this.certificates.close();
      this.finishLogins([...this.logins.keys()]);
      this.network = this.network.then(async () => { await this.session.closeAllConnections(); await this.session.clearAuthCache(); });
    } else {
      this.network = this.network.then(async () => {
        if (this.port !== port || this.closed) return;
        this.session.disableNetworkEmulation();
        // An application's launch loads its own tabs again.
        if (!this.application) for (const tab of this.tabs.values()) tab.reconnected();
      });
    }
    this.network = this.network.catch(error => console.error('Could not update browser connection', error));
  }

  private addDownload(path: string, name: string, total: number, item?: DownloadItem, tab?: string) {
    const id = randomUUID();
    let interrupted = false;
    const done = this.owner.request('transfer-download', id, {
      workspaceId: this.info.id, tabId: tab, source: browserSessionName(this.info), name, total: total || undefined,
      staged: item ? undefined : path,
    }).then(() => {
      if (item && tab && download.choosing && !interrupted) this.muted.add(tab);
    }, console.error).finally(async () => {
      this.downloads.delete(id);
      if (download.item) {
        const stopped = once(download.item, 'done');
        download.item.cancel();
        await stopped;
      }
      discard(path);
    });
    const download: Download = { item, tab, choosing: true, done };
    this.downloads.set(id, download);
    if (!item) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = (state: 'progressing' | 'cancelled' | 'interrupted' | { completed: string }) => {
      void this.owner.request('transfer-report', id, {
        state, bytes: item.getReceivedBytes(), total: item.getTotalBytes() || undefined,
      }).catch(console.error);
    };
    item.once('done', (_event, state) => {
      clearTimeout(timer);
      download.item = undefined;
      if (!this.downloads.has(id)) return;
      interrupted ||= state === 'interrupted';
      report(interrupted ? 'interrupted' : state === 'completed' ? { completed: path } : state);
    });
    item.on('updated', (_event, state) => {
      if (state === 'interrupted') { interrupted = true; item.cancel(); return; }
      timer ??= setTimeout(() => { timer = undefined; report('progressing'); }, 250);
    });
  }
  async save(name: string, data: Buffer, tab: string) {
    const path = stage();
    try { await writeFile(path, data); }
    catch (error) { discard(path); throw error; }
    if (this.closed) { discard(path); return; }
    this.addDownload(path, name, data.length, undefined, tab);
  }
  async saveDownload(id: string, destination: SaveDestination) {
    const download = this.downloads.get(id);
    if (!download?.choosing) return;
    await this.owner.request('transfer-save', id, destination);
    download.choosing = false;
    download.item?.resume();
  }
  disposeView(view: WebContentsView, window: BrowserWindow) {
    const contents = view.webContents;
    if (!window.isDestroyed()) {
      if (contents && !contents.isDestroyed() && contents.isFocused()) window.webContents.focus();
      window.contentView.removeChildView(view);
    }
    if (!contents || contents.isDestroyed()) return Promise.resolve();
    const destroyed = new Promise<void>(resolve => contents.once('destroyed', () => resolve()));
    contents.close({ waitForBeforeUnload: false });
    return destroyed;
  }
  /** The address a tab is sent to for what the user entered: an HTTP or HTTPS address, or the source of one. */
  url(input: string): string {
    const value = input.trim(), source = /^view-source:/i.test(value);
    const address = source ? value.slice(12) : value;
    const url = new URL(/^https?:\/\//i.test(address) ? address : `http://${address}`);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('Enter an HTTP or HTTPS URL');
    return `${source ? 'view-source:' : ''}${url.href}`;
  }
  /** Opens a tab once the session's network is settled. */
  async open(options: TabOptions) {
    await this.network;
    if (this.closed) throw new Error('Browser is closed');
    if (this.info.application && this.tabs.size) throw new Error('Application tabs cannot contain browser tabs');
    new BrowserTabController(this, options);
  }
  reopenable(url: string) {
    this.closedTabs = [...this.closedTabs.filter(item => item !== url), url].slice(-reopenLimit);
    this.info.closedTabs = this.closedTabs.length;
  }
  /**
   * Keeps an application's blank popup out of sight until its opener sends it to a web address, which opens in an
   * ordinary session of the connection instead; it closes then, or after a while without one.
   */
  handOff(contents: WebContents) {
    const finish = (url?: string) => {
      clearTimeout(timer);
      if (url && !this.closed) this.openPopup?.(this.info.connectionId, url, this.info.id);
      if (!contents.isDestroyed()) contents.close();
    };
    const timer = setTimeout(finish, 30000);
    this.held.add(contents);
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, target) => {
      event.preventDefault();
      if (webAddress(target)) finish(target);
    });
    contents.once('destroyed', () => { clearTimeout(timer); this.held.delete(contents); });
  }
  async action(action: string, tabId?: string, input?: string, userInitiated = false) {
    if (this.closed) {
      if (action === 'close' || action === 'close-workspace') return this.closing;
      throw new Error('Browser is closed');
    }
    if (['navigate', 'reload', 'hard-reload', 'back', 'forward'].includes(action)) await this.network;
    if (this.closed) throw new Error('Browser is closed');
    if (action === 'close-workspace') return this.close();
    if (action === 'new') return this.open({ url: input ? this.url(input) : undefined });
    if (action === 'reopen') {
      const url = this.closedTabs.pop();
      this.info.closedTabs = this.closedTabs.length;
      if (url) await this.open({ url });
      return;
    }
    await this.tabs.get(tabId ?? this.info.activeTab ?? '')?.action(action, input, userInitiated);
  }
  render() {
    for (const tab of this.tabs.values()) {
      const shown = this.display.visible === this.info.id && this.info.activeTab === tab.info.id;
      tab.render(shown ? this.display.bounds : undefined, shown ? this.display.toolsBounds : undefined);
    }
  }
  async pageShortcut(name: PageShortcut, tabId: string) {
    if (this.info.application || !this.tabs.get(tabId)?.info.url) return;
    if (name === 'find') { this.tabs.get(tabId)!.window.webContents.focus(); this.shortcut(this.info.id, 'find', tabId); }
    else await this.action(name, tabId, undefined, true);
  }
  close(force = false): Promise<void> {
    if (this.closing) return this.closing;
    if (!force && this.hasDownloadDialog()) return Promise.reject(new Error('Close the download dialog first'));
    this.closed = true;
    this.owner.entries.delete(this.info.id);
    this.owner.host.entries.delete(this.info.id);
    this.application?.close();
    this.certificates.close();
    for (const contents of this.held) if (!contents.isDestroyed()) contents.close();
    const done = this.closing = Promise.resolve().then(async () => {
      this.finishLogins([...this.logins.keys()]);
      this.port = undefined;
      await this.network;
      this.stopDownloads();
      await Promise.all([...this.downloads].map(async ([id, download]) => {
        await this.owner.request('transfer-cancel', id).catch(console.error);
        await download.done;
      }));
      await Promise.all([...this.tabs.values()].map(tab => tab.close()));
      await this.session.closeAllConnections();
      await this.session.clearAuthCache();
      await this.session.clearStorageData();
      await this.session.clearCache();
    }).finally(() => { this.owner.retiring.delete(done); this.changed(); });
    this.owner.retiring.add(done);
    this.changed();
    return done;
  }
}
