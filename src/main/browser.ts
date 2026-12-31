import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BrowserWindow, ContextMenuParams } from 'electron';
import { applications, type ApplicationId, type Connection, type Download, type PageKeyAction, type Event, type SavedTabRef } from '../shared';
import { ApplicationSession } from './application-session';
import type { BrowserWindowController } from './browser-window';
import { BrowserSession } from './browser-session';

export type SavedPage =
  | { type: 'open-saved'; connectionId: string; action: 'open'; saved: SavedTabRef; url?: string; application?: ApplicationId | 'url' }
  | { type: 'open-saved'; connectionId: string; action: 'navigate'; workspaceId: string; tabId: string; url: string };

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
  downloads?: Download[];
  port?: number;
  private count = 0;
  private saved = {};
  closed = false;
  constructor(public info: Connection, readonly request: (method: string, ...args: unknown[]) => Promise<unknown>, private publish: () => void,
    readonly host: BrowserWindowController, readonly window: BrowserWindow,
    readonly shortcut: (id: string, action: PageKeyAction) => void, readonly send: (event: Event) => void) {}
  async open(url?: string, session?: string, fallback = false, application?: ApplicationId | 'url', saved?: SavedTabRef) {
    await this.request('enable-integration');
    const named = session ? this.entries.get(session) : undefined;
    const usable = named && !named.info.application ? named : undefined;
    if (session && session !== 'new' && !usable && !fallback) throw new Error('Browser is closed');
    const existing = session === 'new' ? undefined : usable ?? this.sessions()[0];
    const builtin = application && application !== 'url' ? application : undefined;
    const title = saved?.name ?? (builtin && applications[builtin].name);
    const entry = existing ?? await this.create(application, title);
    try {
      await entry.open({ url, saved, title });
      if (builtin) {
        entry.application = new ApplicationSession(entry);
        await this.request('application-start', entry.info.id, builtin);
        // Core publishes the initial application state before the request resolves.
        this.host.entries.set(entry.info.id, entry);
        this.changed();
      }
    } catch (error) { if (!existing) await entry.close(true); throw error; }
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
  private async create(application?: ApplicationId | 'url', name?: string) {
    await Promise.all(this.retiring);
    if (this.closed || this.info.status !== 'connected') throw new Error('Connection is not connected');
    // Only ordinary sessions take a color; an application is shown as itself.
    const siblings = [...this.entries.values()].filter(entry => !entry.info.application);
    const used = new Set(siblings.map(entry => entry.info.color));
    const color = application ? undefined : Array.from({ length: 9 }, (_, index) => index).find(index => !used.has(index)) ?? siblings.length % 9;
    const entry = new BrowserSession(this, { id: randomUUID(), connectionId: this.info.id, ...color !== undefined && { color }, tabs: [], closedTabs: 0, ...application && { name }, ...application === 'url' && { application: { application } } });
    await entry.start();
    if (this.closed) { await entry.close(true); throw new Error('Connection is closed'); }
    this.entries.set(entry.info.id, entry);
    if (!application || application === 'url') this.host.entries.set(entry.info.id, entry);
    entry.sync();
    this.changed();
    return entry;
  }
  private reportTabs(failed?: string) {
    const sessions = [...this.entries.values()];
    const count = sessions.reduce((total, entry) => total + entry.info.tabs.length, 0);
    const saved = Object.fromEntries(sessions.flatMap(({ info }) => info.tabs.flatMap(tab =>
      tab.saved ? [[tab.saved.id, { workspaceId: info.id, tabId: tab.id, failed: !!tab.error }]] : [])));
    if (failed || count !== this.count || !isDeepStrictEqual(this.saved, saved)) {
      this.count = count;
      this.saved = saved;
      void this.request('browser-tabs', count, saved, failed).catch(console.error);
    }
  }
  changed() {
    if (this.closed) return;
    this.reportTabs();
    this.publish();
  }
  sync(info: Connection, port?: number) {
    this.info = info;
    this.port = port;
    for (const entry of this.entries.values()) entry.sync();
  }
  async openSaved(command: SavedPage) {
    if (command.action === 'navigate') {
      await this.entries.get(command.workspaceId)?.action('navigate', command.tabId, command.url, true);
      return;
    }
    const { application, url, saved } = command;
    try { await this.open(url, application ? 'new' : undefined, false, application, saved); }
    catch (error) { this.reportTabs(saved.id); throw error; }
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
