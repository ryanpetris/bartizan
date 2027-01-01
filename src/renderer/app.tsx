import { endTransfers, receiveTransfer, Transfers } from './transfers';
import { Files, FileDialogs } from './files';
import { RemoteSessions } from './remote-sessions';
import '@xterm/xterm/css/xterm.css';
import { Component, useInsertionEffect, useLayoutEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Movable, pruneWindows, windowEvent, mainVisible } from './windows';
import { createPortal, flushSync } from 'react-dom';
import { browserShortcut, shortcutKey, type State } from '../shared';
import {
  api,
  mainSelection,
  detached,
  type Popout,
  popouts,
  groups,
  updateNavigation,
  currentConnection,
  revisit,
  store,
  type Selection,
  render,
  useStore,
  select,
  showConnect,
  exists,
  stateApplied,
  focusView,
  dialogOpen,
  dialogHost,
  rows,
  itemRows,
  sameRow,
  selectedRow,
  activateTab,
  selectTab,
  activeTab,
  sessionTabs,
  renumber,
  tabIntents,
  connectionOf,
  openTerminal,
  openBrowser,
  run,
} from './store';
import { recordVisits } from './browser-suggestions';
import * as terminals from './terminals';
import { Vncs, NewVnc, VncPrompts } from './vnc';
import * as browser from './browser';
import * as tabState from './tab-state';
import * as errors from './errors';
import { activeTheme } from './themes';
import { WindowFrames, windowTitle, FullscreenHint } from './chrome';
import { Challenges } from './challenges';
import { Settings, openSettings } from './settings';
import { ModalLayer, Modal, watchChildDocuments } from './overlay';
import { Connect } from './connect';
import { SystemMonitor } from './monitor';
import { Details } from './details';
import { Quit, openQuit } from './quit';
import { Questions, ask, withdraw } from './question';
import { KillSession } from './kill-session';
import { Disconnect } from './disconnect';
import { Home } from './home';
import { Button, Icon } from './ui';
import { Menus, showMenu } from './menu';
import { PopupLayer, dismissPopups } from './popup';
import { Tooltip } from './tooltip';
import { ConnectionForm } from './connection-form';

let loaded = false;
let startupError: string | undefined;

function isEditing(target: EventTarget | null) {
  const element = target as HTMLElement | null;
  return !!element?.matches && !element.closest('.xterm') &&
    (element.isContentEditable || element.matches('input, textarea, select'));
}

function pressShortcut(shortcut: NonNullable<ReturnType<typeof browserShortcut>> | 'find', repeat = false, child?: Popout) {
  const selection = child?.row ?? store.selection;
  if (typeof shortcut === 'number' || shortcut === 'next-tab' || shortcut === 'previous-tab') {
    const connectionId = child?.row.connectionId ?? currentConnection();
    if (!connectionId || !selection) return false;
    const items = itemRows(connectionId);
    if (!items.length || typeof shortcut === 'number' && repeat) return true;
    const shown = child?.row ?? selectedRow(selection);
    const current = shown ? items.findIndex(row => sameRow(row, shown)) : -1;
    const next = typeof shortcut === 'number' ? shortcut - 1 :
      shortcut === 'next-tab' ? (current + 1) % items.length :
        (current < 0 ? items.length - 1 : (current + items.length - 1) % items.length);
    const row = items[next];
    if (row && next !== current) {
      const target = detached(row);
      if (target) api.popout(target.key, 'focus');
      else if (child) api.popout(child.key, 'focus-main');
      if (row.kind === 'browser') selectTab(row.id, row.tab);
      else select({ kind: row.kind, id: row.id });
    }
  } else if (shortcut === 'settings') {
    if (!repeat && !dialogOpen()) openSettings();
  } else if (shortcut === 'new-connection') {
    if (!repeat) {
      if (child) api.popout(child.key, 'focus-main');
      showConnect();
    }
  } else {
    if (child && child.row.kind !== 'browser') return false;
    const surface = browser.pageWindow(child?.row.tab);
    const workspace = surface?.current().workspace;
    if (!surface || !workspace) return false;
    if ((shortcut === 'new-tab' || shortcut === 'close-tab' || shortcut === 'reopen-tab') && workspace.application) return false;
    if (!repeat) {
      if (child && (shortcut === 'new-tab' || shortcut === 'reopen-tab')) {
        select({ kind: 'browser', id: workspace.id });
        api.popout(child.key, 'focus-main');
      }
      surface.shortcut(shortcut);
    }
  }
  return true;
}

/** State comes only from state events, which arrive in order; the main process sends one whenever the page loads. */
function applyState(state: State) {
  const earlier = store.state;
  const selection = store.selection;
  const shown = selection && selectedRow(selection);
  // The earlier rows in navigation order, read before the new rows take closed items out of the order.
  const before = rows();
  const connection = currentConnection();
  const connectionOrder = groups().map(group => group.connection.id);
  // A session whose active tab closed shows the tab beside it in navigation order: the one after it, or else the one before.
  const neighbours = new Map<string, string>();
  for (const workspace of earlier.workspaces) {
    const active = activeTab(workspace), now = state.workspaces.find((w) => w.id === workspace.id);
    if (!active || !now || now.tabs.some((t) => t.id === active.id)) continue;
    const order = sessionTabs(workspace), index = order.indexOf(active);
    const next = [...order.slice(index + 1), ...order.slice(0, index).reverse()].find((t) => now.tabs.some((n) => n.id === t.id));
    if (next) neighbours.set(workspace.id, next.id);
  }
  store.state = state;
  for (const previous of earlier.connections) {
    const current = connectionOf(previous.id);
    if (!current || !state.capabilities.localFiles && previous.fileSession && previous.fileSession !== current.fileSession) endTransfers(previous.id, !current);
  }
  updateNavigation();
  pruneWindows();
  renumber();
  terminals.syncSessions(earlier.terminals);
  tabState.prune(state);
  recordVisits(state);
  for (const [workspaceId, tabId] of tabIntents) {
    const workspace = state.workspaces.find((w) => w.id === workspaceId);
    if (!workspace?.tabs.some((t) => t.id === tabId) || workspace.activeTab === tabId) {
      tabIntents.delete(workspaceId);
    }
  }
  for (const [workspaceId, tabId] of neighbours) activateTab(workspaceId, tabId);
  const after = rows();
  const shownSession = shown?.kind === 'browser' && state.workspaces.find((w) => w.id === shown.id)?.tabs.length;
  if (connection && !state.connections.some(item => item.id === connection)) {
    const index = connectionOrder.indexOf(connection);
    const next = [...connectionOrder.slice(index + 1), ...connectionOrder.slice(0, index).reverse()]
      .find(id => state.connections.some(item => item.id === id));
    if (next) revisit(next);
    else store.selection = undefined;
  } else if (shown && !shownSession && !after.some((row) => sameRow(row, shown))) {
    // The shown row went away, or the browser session it belongs to has no tabs left: show the row that took its place in
    // navigation order, or the one before it, within the same connection. Connection pages are selected explicitly.
    const index = before.findIndex((row) => sameRow(row, shown));
    const candidates = [...before.slice(index + 1), ...before.slice(0, index).reverse()];
    const next = candidates.find(
      (row) => row.kind !== 'transfers' && row.kind !== 'monitor' && row.kind !== 'details' && row.kind !== 'remote' && row.connectionId === shown.connectionId && after.some((a) => sameRow(a, row)),
    );
    store.selection = next && { kind: next.kind, id: next.id };
    if (next?.tab) activateTab(next.id, next.tab);
  }
  if (store.fullscreen === 'content' && connection) {
    const owner = connectionOf(connection);
    const disconnected = !owner || (owner.status === 'closed' && earlier.connections.find(item => item.id === connection)?.status !== 'closed');
    const shellEnded = selection?.kind === 'terminal' &&
      earlier.terminals.find(t => t.id === selection.id)?.status !== 'closed' &&
      state.terminals.find(t => t.id === selection.id)?.status === 'closed';
    const lastTabClosed = store.selection?.kind === 'connection' &&
      (selection?.kind === 'terminal' || selection?.kind === 'files' || selection?.kind === 'vnc' || selection?.kind === 'browser');
    if (disconnected || shellEnded || lastTabClosed) void run('window', api.setFullscreen(false));
  }
  // A connecting shell leaves the keyboard with the active editor or search controls.
  const shownTerminal = store.selection?.kind === 'terminal' ? store.selection.id : undefined;
  if (
    state.terminals.find((t) => t.id === shownTerminal)?.status === 'connected' &&
    earlier.terminals.find((t) => t.id === shownTerminal)?.status !== 'connected'
  )
    focusView(() => !isEditing(document.activeElement) && !document.activeElement?.closest('.find-bar') &&
      store.selection?.kind === 'terminal' && store.selection.id === shownTerminal &&
      store.state.terminals.find((t) => t.id === shownTerminal)?.status === 'connected');
  if (!loaded && !store.selection) select({ kind: 'connect' });
  loaded = true;
  render();
  stateApplied();
}

const focusables = (container: HTMLElement) =>
  [
    ...container.querySelectorAll<HTMLElement>(
      container.dataset.focusItems ?? 'button:not(:disabled), input:not(:disabled)',
    ),
  ].filter((item) => item.offsetParent !== null);
/**
 * Captures focus before React changes the DOM, in the dialogs' document while a dialog is open. When the focused control
 * disappears, focus moves to the item with the same ID in its `data-focus-group`, or else to its own item, the nearest
 * following item or the nearest preceding one that remains; otherwise to the selected view. A group's
 * `data-focus-items` selects its items, and any other control belongs to the item before it.
 */
class FocusRecovery extends Component<{ children: ReactNode }> {
  private selection: Selection;
  private tab?: string;
  // An explicit selection also activates the same row again. A browser can change tabs within that row's session.
  // While a dialog holds the page, remember the last view that had the keyboard until the dialog closes.
  private activateSelection() {
    if (dialogOpen() || document.getElementById('app')!.inert) return false;
    const tab = tabState.currentTab().tab?.id;
    if (this.selection === store.selection && this.tab === tab) return false;
    const automatic = this.selection === store.selection || (this.selection && !exists(store.state, this.selection));
    this.selection = store.selection;
    this.tab = tab;
    // A page opening or closing a tab leaves an edit in navigation alone.
    const focused = document.activeElement;
    if (!automatic || !isEditing(focused) || focused?.closest('.view')) focusView();
    return true;
  }
  componentDidMount() {
    this.activateSelection();
  }
  getSnapshotBeforeUpdate() {
    const focused = (dialogOpen() ? dialogHost.document : document).activeElement;
    if (!(focused instanceof (focused?.ownerDocument.defaultView ?? window).HTMLElement)) return undefined;
    const group = focused.closest<HTMLElement>('[data-focus-group]');
    const items = group ? focusables(group) : [];
    const index = items.reduce(
      (found, item, position) =>
        item === focused || item.compareDocumentPosition(focused) & Node.DOCUMENT_POSITION_FOLLOWING ? position : found,
      -1,
    );
    const nearest = index < 0 ? items : [...items.slice(index), ...items.slice(0, index).reverse()];
    return { focused, id: focused.dataset.id, group: group?.dataset.focusGroup, nearest };
  }
  componentDidUpdate(_props: unknown, _state: unknown, snapshot: ReturnType<FocusRecovery['getSnapshotBeforeUpdate']>) {
    const switched = this.activateSelection();
    const root = snapshot?.focused.ownerDocument;
    const lost =
      snapshot &&
      root &&
      (!snapshot.focused.isConnected || snapshot.focused.closest('[hidden]')) &&
      (root.activeElement === root.body || root.activeElement === snapshot.focused);
    if (!switched && lost) {
      const group = root.querySelector<HTMLElement>(`[data-focus-group="${snapshot.group}"]`);
      const items = group ? focusables(group) : [];
      const target =
        items.find((item) => snapshot.id && item.dataset.id === snapshot.id) ??
        snapshot.nearest.find((item) => items.includes(item));
      if (target) target.focus();
      else focusView();
    }
  }
  render() {
    return this.props.children;
  }
}
/** A connection in view with nothing open, and what a connected one can open. */
function NothingOpen() {
  const selection = store.selection;
  const connection = selection?.kind === 'connection' ? connectionOf(selection.id) : undefined;
  return (
    <section className="view empty-state empty-view" aria-label="Nothing Open" hidden={!connection}>
      <span className="empty-mark">
        <Icon name="terminal" />
      </span>
      <p>Nothing Open</p>
      {connection?.status === 'connected' && (
        <div className="empty-actions">
          <Button icon="terminal" onClick={() => void openTerminal(connection.id)}>
            New Terminal
          </Button>
          {store.state.capabilities.embeddedBrowser && (
            <Button icon="window" onClick={() => void openBrowser(connection.id)}>
              New Browser
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
let tabNavigation = false;
function updateFocusOutlines() {
  const root = document.documentElement;
  if (store.state.settings?.ui.focus_outlines === 'always') root.dataset.focusOutlines = 'always';
  else if (tabNavigation) root.dataset.focusOutlines = 'tab';
  else delete root.dataset.focusOutlines;
}
const keydown = (event: KeyboardEvent) => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return;
  const { key, code, ctrlKey: control, metaKey: meta, altKey: alt, shiftKey: shift } = event;
  const child = [...popouts.values()].find(item => item.content.ownerDocument.defaultView === event.currentTarget);
  if (dialogOpen(child)) return;
  const selection = child?.row ?? store.selection;
  const shortcut = browserShortcut({ key, code, control, meta, alt, shift });
  const terminalKey = control && shift && !alt && !meta && shortcutKey({ key, code });
  if ((terminalKey === 't' || terminalKey === 'w') && !isEditing(event.target) && (selection?.kind === 'terminal' || selection?.kind === 'connection')) {
    const connectionId = child?.row.connectionId ?? currentConnection();
    if (terminalKey === 't' && connectionId && connectionOf(connectionId)?.status === 'connected') {
      if (!event.repeat) {
        if (child) api.popout(child.key, 'focus-main');
        void openTerminal(connectionId);
      }
    } else if (terminalKey === 'w' && selection.kind === 'terminal') {
      if (!event.repeat) void run('session', api.closeTerminal(selection.id), connectionId);
    } else return;
  } else if (shortcut === undefined || !pressShortcut(shortcut, event.repeat, child)) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
};
function watchNavigation(target: Document) {
  if (target.documentElement.classList.contains('popout')) target.defaultView!.addEventListener('keydown', keydown, true);
  // A terminal or remote desktop stops Tab before it bubbles here when it takes the key itself.
  target.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const groupKey = event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End';
    if (event.key !== 'Tab' && !(groupKey && event.target !== target.activeElement)) return;
    tabNavigation = true;
    updateFocusOutlines();
  });
  target.addEventListener('pointerdown', () => {
    tabNavigation = false;
    updateFocusOutlines();
  }, true);
}
watchNavigation(document);
watchChildDocuments(watchNavigation);

function App() {
  useStore();
  const settings = loaded ? store.state.settings : undefined;
  useInsertionEffect(updateFocusOutlines, [settings?.ui.focus_outlines === 'always']);
  const appearance = settings?.ui.color_mode ?? 'system', theme = settings?.ui.theme,
    terminalAppearance = settings?.terminal.color_mode;
  // Apply both palettes before the views measure themselves.
  useInsertionEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)');
    const update = () => {
      const mode = appearance === 'system' ? (system.matches ? 'dark' : 'light') : appearance;
      document.documentElement.dataset.appearance = mode;
      if (terminalAppearance) terminals.applyTheme(mode, terminalAppearance === 'match' ? mode : terminalAppearance);
    };
    if (theme) document.documentElement.dataset.theme = theme;
    update();
    system.addEventListener('change', update);
    return () => system.removeEventListener('change', update);
  }, [appearance, terminalAppearance, theme]);
  useInsertionEffect(() => {
    document.documentElement.dataset.fullscreen = store.fullscreen || '';
  }, [store.fullscreen]);
  useLayoutEffect(() => {
    document.title = windowTitle();
  });
  useLayoutEffect(() => {
    const unsubscribe = api.onEvent((event) => {
      switch (event.type) {
        case 'window-visibility':
        case 'popout-return':
        case 'popout-fullscreen':
          windowEvent(event);
          break;
        case 'fullscreen':
          if (store.fullscreen === event.mode) break;
          store.fullscreen = event.mode;
          render();
          if (event.mode === 'content') focusView();
          break;
        case 'transport':
          // A menu offers what the backend could do as it opened.
          if (event.error) {
            dismissPopups();
            terminals.detached();
            if (store.state.capabilities.localFiles) {
              for (const connection of store.state.connections) endTransfers(connection.id, false);
              render();
            }
          } else terminals.reattached();
          if (!loaded) { startupError = event.error; render(); }
          else errors.transportError(event.error);
          break;
        case 'state':
          applyState(event.state);
          break;
        case 'transfer-update':
        case 'transfer-progress':
        case 'transfer-clear':
          receiveTransfer(event);
          break;
        case 'data':
          terminals.write(event.id, event.data);
          break;
        case 'menu':
          showMenu(event);
          break;
        case 'close-popup':
          dismissPopups();
          break;
        case 'errors':
          errors.receive(event.log, event.initial);
          break;
        case 'select-browser':
          if (!dialogOpen() && exists(store.state, { kind: 'browser', id: event.id }))
            select({ kind: 'browser', id: event.id });
          break;
        case 'browser-shortcut': {
          const child = event.tabId ? popouts.get('tab:' + event.tabId) : undefined;
          if (dialogOpen(child)) break;
          if (child) pressShortcut(event.action, false, child);
          else if (store.selection?.kind === 'browser' && store.selection.id === event.id) pressShortcut(event.action);
          break;
        }
        case 'open-settings':
          if (!dialogOpen()) openSettings();
          break;
        case 'paste-and-go':
          if (!dialogOpen(popouts.get('tab:' + event.tabId))) browser.pageWindow(event.tabId)?.go(event.text);
          break;
        case 'confirm-quit':
          openQuit();
          break;
        case 'question':
          ask(event.id, event.question);
          break;
        case 'question-withdrawn':
          withdraw(event.id);
          break;
        case 'favicon':
        case 'found':
        case 'target-url':
          tabState.receive(event);
          break;
      }
    });

    window.addEventListener('keydown', keydown, true);
    return () => {
      unsubscribe();
      window.removeEventListener('keydown', keydown, true);
    };
  }, []);
  if (!loaded && startupError) return <main className="startup-error" role="alert">{startupError}</main>;
  if (!loaded) return null;
  const { Chrome } = activeTheme();
  const selection = mainSelection();
  const pages = rows().map(row => {
    const child = popouts.get(row.kind + ':' + row.id);
    if (!child && (row.kind !== selection?.kind || row.id !== selection.id)) return;
    const page = row.kind === 'remote' ? <RemoteSessions connectionId={row.id} />
      : row.kind === 'details' ? <Details connectionId={row.id} />
      : row.kind === 'transfers' ? <Transfers connectionId={row.id} />
      : row.kind === 'monitor' ? <SystemMonitor connectionId={row.id} visible={child?.visible ?? mainVisible} />
      : null;
    return page && <Movable key={row.kind + ':' + row.id} target={child?.content}>{page}</Movable>;
  });
  return (
    <ModalLayer>
      <FocusRecovery>
        <Chrome />
        <FullscreenHint />
        <main className="main">
          <terminals.Terminals />
          <Vncs />
          <Files />
          <browser.Browser />
          {pages}
          {[...popouts.values()].filter(child => child.row.kind === 'browser').map(child =>
            createPortal(<browser.Browser child={child} />, child.content, child.key))}
          <WindowFrames />
          <Connect />
          <NothingOpen />
          {!store.selection && <Home />}
          <errors.Toasts finding={terminals.findOpen()} />
        </main>
        <Modal>
          <ConnectionForm />
          <Challenges />
          <NewVnc />
          <VncPrompts />
          <FileDialogs />
          <Settings />
          <errors.Errors />
          <Quit />
          <Questions />
          <KillSession />
          <Disconnect />
        </Modal>
        <PopupLayer />
        <Menus />
        <Tooltip />
      </FocusRecovery>
    </ModalLayer>
  );
}
// Subscribe to IPC before the page finishes loading and the main process sends its initial state.
flushSync(() => createRoot(document.getElementById('app')!).render(<App />));
