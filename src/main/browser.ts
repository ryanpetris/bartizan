import { randomUUID } from 'node:crypto';
import type { BrowserWindow, ContextMenuParams } from 'electron';
import { applications, type ApplicationId, type Connection, type Download, type PageKeyAction, type Event, type Workspace, type SavedTabRef } from '../shared';
import type { SavedTab } from '../core/config-schema';
import type { HelperMessage } from '../helper-messages';
import { ApplicationSession } from './application-session';
import type { BrowserWindowController } from './browser-window';
import { BrowserSession } from './browser-session';

export type SavedPage = Extract<SavedTab, { type: 'browser' | 'application' }>;

/** Browser sessions owned by one connection. */
export class Browsers {
  readonly entries = new Map<string, BrowserSession>();
  /** The keys of the connection's items in navigation order; sessions it does not name follow in the order they opened. */
  order: string[] = [];
  readonly retiring = new Set<Promise<void>>();
  openPopup?: (connectionId: string, url: string, from: string) => void;
  openExternal?: (connectionId: string, url: string) => void;
  pageMenu?: (workspaceId: string, tabId: string, params: ContextMenuParams) => void;
  added?: () => void;
  readonly applications = new Map<string, ApplicationSession>();
  downloads?: Download[];
  port?: number;
  private count = 0;
  closed = false;
  constructor(public info: Connection, readonly request: (method: string, ...args: unknown[]) => Promise<unknown>, private publish: () => void,
    readonly host: BrowserWindowController, readonly window: BrowserWindow,
    readonly shortcut: (id: string, action: PageKeyAction) => void, readonly send: (event: Event) => void) {}
  async open(url?: string, session?: string, fallback = false, application?: Pick<Workspace, 'name' | 'application'>, saved?: SavedTabRef) {
    await this.request('enable-integration');
    const named = session ? this.entries.get(session) : undefined;
    const usable = named && !named.info.application ? named : undefined;
    if (session && session !== 'new' && !usable && !fallback) throw new Error('Browser is closed');
    const existing = session === 'new' ? undefined : usable ?? this.sessions()[0];
    const entry = existing ?? await this.create(application);
    try { await entry.open({ url, saved, title: saved?.name ?? application?.name }); }
    catch (error) { if (!existing) await entry.close(true); throw error; }
    return entry.info.id;
  }
  private rank(entry: BrowserSession) { const index = this.order.indexOf(`session:${entry.info.id}`); return index < 0 ? Infinity : index; }
  /** The ordinary sessions, in navigation order. */
  sessions() { return [...this.entries.values()].filter(entry => !entry.info.application).sort((a, b) => this.rank(a) - this.rank(b)); }
  /** The ordinary session nearest after navigation item `from`, or else nearest before it, or else the first. */
  nearest(from?: string) {
    const sessions = this.sessions(), origin = from ? this.order.indexOf(from) : -1;
    if (origin < 0) return sessions[0];
    return sessions.find(entry => this.rank(entry) > origin) ?? sessions.filter(entry => this.rank(entry) < origin).at(-1);
  }
  private async create(application?: Pick<Workspace, 'name' | 'application'>) {
    await Promise.all(this.retiring);
    if (this.closed || this.info.status !== 'connected') throw new Error('Connection is not connected');
    // Only ordinary sessions take a color; an application is shown as itself.
    const siblings = [...this.entries.values()].filter(entry => !entry.info.application);
    const used = new Set(siblings.map(entry => entry.info.color));
    const color = application ? undefined : Array.from({ length: 9 }, (_, index) => index).find(index => !used.has(index)) ?? siblings.length % 9;
    const entry = new BrowserSession(this, { id: randomUUID(), connectionId: this.info.id, ...color !== undefined && { color }, tabs: [], closedTabs: 0, ...application });
    await entry.start();
    if (this.closed) { await entry.close(true); throw new Error('Connection is closed'); }
    this.entries.set(entry.info.id, entry); this.host.entries.set(entry.info.id, entry);
    entry.sync();
    this.changed();
    return entry;
  }
  changed() {
    if (this.closed) return;
    const sessions = [...this.entries.values()];
    const count = sessions.reduce((total, entry) => total + entry.info.tabs.length, 0);
    if (this.count !== count) {
      this.count = count;
      const saved = sessions.some(entry => entry.info.tabs.some(tab => tab.saved));
      void this.request('browser-tabs', count, saved).catch(console.error);
    }
    this.publish();
  }
  sync(info: Connection, port?: number) {
    const previous = this.info.status;
    this.info = info;
    this.port = port;
    if (info.status !== 'connected') {
      for (const application of this.applications.values()) application.fail('Connection disconnected');
    }
    for (const entry of this.entries.values()) {
      entry.sync();
      if (previous !== 'connected' && info.status === 'connected') {
        const event = entry.info.application?.event;
        if (event?.type === 'applications.ended' && event.reason !== 'cancelled') entry.application?.retry(true);
      }
    }
  }
  receive(message: HelperMessage) {
    if (message.type === 'helper.error') {
      for (const application of this.applications.values()) application.fail(message.message);
    } else if ('launchId' in message && message.type !== 'applications.spawned') {
      this.applications.get(message.launchId)?.receive(message);
    }
  }
  showingSaved(id: string) {
    return [...this.entries.values()].some(({ info }) => info.application?.event?.type !== 'applications.ended'
      && info.tabs.some(tab => tab.saved?.id === id && !tab.error));
  }
  async openSaved(id: string, tab: SavedPage) {
    if (this.info.status !== 'connected') throw new Error('Connection is not connected');
    for (const browser of this.entries.values()) {
      const page = browser.info.tabs.find(t => t.saved?.id === id);
      if (!page) continue;
      const event = browser.info.application?.event;
      if (event?.type === 'applications.ended' || (page.error && event?.type === 'applications.ready' && browser.application?.relaunches))
        await browser.application?.retry();
      else if (page.error && !browser.application && tab.url) await browser.action('navigate', page.id, tab.url, true);
      else if (page.error && event?.type === 'applications.ready') await browser.action('reload', page.id);
      return;
    }
    const saved = { id, name: tab.name ?? id };
    if (tab.type === 'application' && tab.builtin) await this.openApplication(tab.builtin, saved);
    else {
      const app = tab.type === 'application';
      await this.open(tab.url, app ? 'new' : undefined, false,
        app ? { name: saved.name, application: { application: 'url' } } : undefined, saved);
    }
  }
  async openApplication(application: ApplicationId, saved?: SavedTabRef) {
    const id = await this.open(undefined, 'new', false, { name: saved?.name ?? applications[application].name, application: ApplicationSession.initial(application) }, saved);
    const browser = this.entries.get(id)!;
    browser.application = new ApplicationSession(this, browser, application);
    browser.application.start();
    return id;
  }
  progress(id: string, bytes: number) {
    for (const entry of this.entries.values()) if (entry.published(id, bytes)) return true;
    return false;
  }
  async closeConnection() {
    this.closed = true;
    await Promise.all([...this.retiring, ...[...this.entries.values()].map(entry => entry.close(true))]);
  }
}
