import { isDeepStrictEqual } from 'node:util';
import type { ApplicationState } from '../shared';
import type { BrowserSession } from './browser-session';

export type ApplicationUpdate = {
  type: 'application'; connectionId: string; workspaceId: string;
  state: ApplicationState; action: 'navigate' | 'reload' | null;
};

export class ApplicationSession {
  private last?: { loading: boolean; loaded: boolean; committed: string };
  constructor(private readonly browser: BrowserSession) {}
  private request(method: string, ...args: unknown[]) {
    return this.browser.owner.request(method, this.browser.info.id, ...args);
  }
  receive({ state, action }: ApplicationUpdate) {
    const browser = this.browser;
    browser.info.application = state;
    const tab = browser.info.tabs[0];
    if (tab && action === 'navigate' && state.event.type === 'applications.ready') {
      this.last = undefined;
      tab.error = undefined;
      tab.url = '';
      void browser.action('navigate', tab.id, state.event.view.url).catch(() => {
        if (!browser.closed) void this.request('application-navigation', state.event.launchId, { type: 'failed' }).catch(console.error);
      });
    } else if (tab && action === 'reload') {
      void browser.action('reload', tab.id, undefined, true).catch(console.error);
    }
    browser.owner.changed();
  }
  browserChanged() {
    const browser = this.browser;
    if (browser.closed) return;
    const tab = browser.info.tabs[0], state = browser.info.application;
    if (!tab) { void browser.close(true); return; }
    if (state?.event?.type !== 'applications.ready') return;
    const contents = browser.tabs.get(tab.id)?.view.webContents;
    // Chromium can report a pending address before navigation commits.
    const committed = contents && !contents.isDestroyed() ? contents.getURL() : '';
    const page = {
      loading: tab.loading, loaded: !!tab.url && !tab.error,
      committed,
    };
    if (isDeepStrictEqual(page, this.last)) return;
    this.last = page;
    void this.request('application-navigation', state.event.launchId, { type: 'page', ...page }).catch(console.error);
  }
  coreClosed() {
    const state = this.browser.info.application;
    if (state?.event && state.event.type !== 'applications.ended') {
      state.event = { type: 'applications.ended', launchId: state.event.launchId, reason: 'failed',
        error: { code: 'connection_failed', message: 'Connection disconnected' } };
    }
  }
  retry() { return this.request('application-retry'); }
  respond(consentId: string, accepted: boolean) { return this.request('application-respond', consentId, accepted); }
  close() {
    if (!this.browser.owner.closed) void this.request('application-stop').catch(console.error);
  }
}
