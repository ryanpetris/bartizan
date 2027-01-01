import { createContext, useContext, useLayoutEffect, useRef, type CSSProperties, type HTMLAttributes, type ReactNode, type SyntheticEvent } from 'react';
import { windowAction } from './windows';
import { popouts, rows } from './store';
import { applications, browserSessionName, pageAddress, type BrowserAction, type Connection, type Workspace, type BrowserTab, type TerminalSession, type VncSession } from '../shared';
import { Icon, IconButton, colorStyle, distinctLabels, moveFocus, keyHint, pageHint, type IconName } from './ui';
import {
  api,
  store,
  run,
  select,
  selectTab,
  activateTab,
  activeTab,
  groups,
  currentConnection,
  itemOrdinals,
  connectionOf,
  filesName,
  remotePaths,
  terminalName,
  sessionColor,
  statusText,
  failed,
  terminalState,
  reconnectTerminal,
  openTerminal, openFiles,
  openBrowser,
  openApplication,
  openSavedTab,
  savedTabIcon,
  applicationIcon,
  openBrowserTab,
  render,
  reconnect,
  removeConnection,
  onViewActivated,
  scopeKeys,
  moveKey,
  sessionTabs,
  revisit,
  activeManifest,
  vncName,
  remoteVisible,
  type Group,
} from './store';
import { closeVnc, openNewVnc, reconnectVnc, vncStatus } from './vnc';
import { pageVisible } from './browser';
import { showDragPreview } from './popup';
import { openMenu, connectionChanges, type MenuItem } from './menu';
import { faviconOf, dropFavicon } from './tab-state';
import { hasOtherError } from './errors';
import { transferIndicator } from './transfers';
import { openDetails } from './details';
import { Identicon, destinationSeed } from './identicon';
import { disconnect } from './disconnect';
import { pageName } from './chrome';
import { connectionNeedsAttention, terminalBellLabel, terminalNeedsAttention } from './terminal-attention';

const actionsStyle = (count: number) => ({ '--actions': count }) as CSSProperties;
/** Whether rows show their labels as their titles, for a theme that lays the rows out without their labels in sight. */
export const LabelTitles = createContext(false);
export const ConsoleOrdinals = createContext<ReadonlyMap<string, number> | undefined>(undefined);
const bell = <span className="terminal-bell" aria-hidden="true" />;
/** The focusable navigation items. Row actions belong to the item before them. */
export const navItems = '.nav-item, .connection-titles, .home-button';
/** Whether the theme's lists run across the window. */
const horizontal = () => activeManifest().axis === 'horizontal';
const handleOf = (event: SyntheticEvent<HTMLElement>) => {
  const handle = (event.target as Element).closest<HTMLElement>(navItems);
  return handle?.closest('[data-order-key]') === event.currentTarget ? handle : undefined;
};
/** Groups of menu items, leaving out empty ones, with a separator between each two. */
export const menuGroups = (...groups: MenuItem[][]): MenuItem[] =>
  groups.filter((group) => group.length).flatMap((group, index) => (index ? [{ separator: true } as const, ...group] : group));
/**
 * The commands of a unit's context menu besides those that move it: `actions` come before them and `closing`, which
 * close or remove the unit, after them. The menu closes as connection `connectionId`, which they depend on, connects or
 * disconnects.
 */
type UnitMenu = { actions?: MenuItem[]; closing?: MenuItem[]; connectionId?: string };

/** Copy the item's theme context outside the scrolling list so the preview keeps its layout without affecting the list. */
function dragPreview(source: HTMLElement, box: DOMRect, signal: AbortSignal) {
  const layer = document.createElement('div');
  layer.className = 'drag-layer';
  layer.inert = true;
  const marker = document.createElement('div');
  marker.className = 'drop-marker';
  marker.hidden = true;
  const preview = document.createElement('div');
  preview.className = 'drag-preview';
  Object.assign(preview.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
  const copy = source.cloneNode(true) as HTMLElement;
  copy.classList.add('drag-copy');
  if (source.previousElementSibling) copy.classList.add('has-previous');
  let content = copy;
  for (let parent = source.parentElement; parent && parent.id !== 'app'; parent = parent.parentElement) {
    const context = document.createElement('div');
    context.className = `drag-context ${parent.className}`;
    context.style.cssText = parent.style.cssText;
    context.append(content);
    content = context;
  }
  preview.append(content);
  layer.append(marker, preview);
  if (pageVisible()) showDragPreview(layer, signal);
  else document.body.append(layer);
  signal.addEventListener('abort', () => layer.remove());
  return { preview, marker };
}

/** Keep a click within the button intact. Once the pointer leaves it, capture on the row so a drop cannot click it. */
function startDrag(source: HTMLElement, handle: HTMLElement, { pointerId, clientX, clientY }: React.PointerEvent, scope: string, key: string) {
  const origin = source.getBoundingClientRect();
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const selector = `[data-order-scope="${CSS.escape(scope)}"]`;
  const across = horizontal();
  let drag: ReturnType<typeof dragPreview> | undefined, before: string | undefined;
  const cancel = () => {
    listeners.abort();
    source.classList.remove('dragging');
  };
  let x = clientX, y = clientY;
  const mark = (target: Element | null, reveal: boolean) => {
    // Gaps and the rest of the window keep the last marked position.
    const row = target?.closest<HTMLElement>(selector);
    if (!row || !drag) return;
    if (reveal) target?.closest('.row, .connection-chip')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const { marker } = drag;
    const keys = scopeKeys(scope), box = row.getBoundingClientRect();
    const after = across ? x > box.left + box.width / 2 : y > box.top + box.height / 2;
    const id = row.dataset.orderKey!;
    before = after ? keys[keys.indexOf(id) + 1] : id;
    marker.hidden = before === key || keys[keys.indexOf(key) + 1] === before;
    if (marker.hidden) return;
    if (across) {
      marker.style.left = `${after ? box.right : box.left}px`;
      marker.style.top = `${box.top}px`;
      marker.style.height = `${box.height}px`;
    } else {
      const gap = scope === 'connections' ? 5 : 1;
      marker.style.left = `${box.left}px`;
      marker.style.top = `${after ? box.bottom + gap : box.top - gap}px`;
      marker.style.width = `${box.width}px`;
    }
  };
  document.addEventListener('pointermove', event => {
    if (event.pointerId !== pointerId || !source.isConnected) return;
    x = event.clientX;
    y = event.clientY;
    const dx = x - clientX, dy = y - clientY;
    const target = document.elementFromPoint(x, y);
    const inside = handle.contains(target);
    if (!inside && !source.hasPointerCapture(pointerId)) source.setPointerCapture(pointerId);
    if (!drag) {
      if (inside && Math.hypot(dx, dy) < 3) return;
      drag = dragPreview(source, origin, listeners.signal);
      source.classList.add('dragging');
      document.addEventListener('scroll', () => mark(document.elementFromPoint(x, y), false), options);
    }
    drag.preview.style.translate = `${dx}px ${dy}px`;
    mark(target, true);
  }, options);
  document.addEventListener('pointerup', event => {
    if (event.pointerId !== pointerId) return;
    if (drag && !drag.marker.hidden && source.isConnected && document.elementFromPoint(event.clientX, event.clientY)) moveKey(scope, key, before);
    cancel();
  }, options);
  document.addEventListener('pointercancel', event => { if (event.pointerId === pointerId) cancel(); }, options);
  document.addEventListener('lostpointercapture', event => { if (event.target === source && event.pointerId === pointerId) cancel(); }, options);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    // A cancelled pickup must not click the button even if the pointer never left it.
    if (drag && source.isConnected) source.setPointerCapture(pointerId);
    cancel();
  }, options);
  window.addEventListener('blur', cancel, { signal: listeners.signal });
}

/** A navigation item moves within its own list by dragging its main button or using its context menu. */
export function orderable(scope: string, key: string, { actions = [], closing = [], connectionId }: UnitMenu = {}) {
  const moveBy = (offset: -1 | 1) => {
    const keys = scopeKeys(scope),
      index = keys.indexOf(key);
    if (index >= 0 && keys[index + offset] !== undefined) moveKey(scope, key, keys[offset < 0 ? index - 1 : index + 2]);
  };
  return {
    'data-order-key': key,
    'data-order-scope': scope,
    onPointerDown: (event) => {
      const handle = handleOf(event);
      if (handle && event.isPrimary && event.button === 0) startDrag(event.currentTarget, handle, event, scope, key);
    },
    onContextMenu: (event: SyntheticEvent<HTMLElement>) => {
      const handle = handleOf(event);
      if (!handle) return;
      event.preventDefault();
      const keys = scopeKeys(scope),
        index = keys.indexOf(key);
      const action = rowAction(handle);
      openMenu(handle, menuGroups(actions, action ? [action] : [], [
        { label: horizontal() ? 'Move Left' : 'Move Up', disabled: index <= 0, action: () => moveBy(-1) },
        { label: horizontal() ? 'Move Right' : 'Move Down', disabled: index < 0 || index >= keys.length - 1, action: () => moveBy(1) },
      ], closing), { stale: connectionId === undefined ? undefined : connectionChanges(connectionId) });
    },
  } as HTMLAttributes<HTMLElement>;
}
function rowAction(handle: HTMLElement) {
  const { kind, id } = handle.dataset;
  const row = rows().find(r => r.tab ? kind === 'tab' && r.tab === id : r.kind === kind && r.id === id);
  return row && windowAction(row);
}
function Row({
  kind,
  id,
  label,
  current,
  meta = '',
  icon,
  actions,
  persistent,
  onSelect,
  onClose,
  tag: Tag = 'li',
  className = '',
  outer = {},
  tooltip,
  iconTooltip = label,
  attention,
  ...props
}: {
  draggable?: boolean;
  kind: string;
  id: string;
  label: string;
  current?: 'page' | 'true';
  meta?: string;
  icon: ReactNode;
  /** Buttons shown beside the row while it is hovered, focused or current; ones with the `persistent` class always show. */
  actions: ReactNode[];
  persistent?: boolean;
  onSelect(): void;
  /** Closes what the row shows, which a middle click does. */
  onClose?(): void;
  tag?: 'li' | 'div';
  className?: string;
  outer?: React.HTMLAttributes<HTMLElement>;
  tooltip?: string;
  /** Icon-only rows show the label on hover by default. */
  iconTooltip?: string;
  attention?: boolean;
  'aria-description'?: string;
  'data-status'?: string;
  'data-failed'?: string;
  'data-state'?: string;
  'data-workspace'?: string;
}) {
  const titled = useContext(LabelTitles);
  const popped = popouts.has(`${kind}:${id}`);
  const ordinal = useContext(ConsoleOrdinals)?.get(`${kind}:${id}`);
  return (
    <Tag
      className={`row ${current ? 'current' : ''} ${persistent ? 'has-persistent' : ''} ${actions.some(Boolean) ? 'has-actions' : ''} ${className}`.replace(/\s+/g, ' ').trim()}
      {...outer}
      style={{ ...actionsStyle(actions.filter(Boolean).length), ...outer.style }}
    >
      <button
        type="button"
        className="nav-item"
        data-kind={kind}
        data-popped={popped ? '' : undefined}
        onContextMenu={event => {
          if (event.currentTarget.closest('[data-order-key]')) return;
          const action = rowAction(event.currentTarget);
          if (!action) return;
          event.preventDefault();
          openMenu(event.currentTarget, [action]);
        }}
        data-id={id}
        aria-current={current}
        aria-keyshortcuts={ordinal === undefined ? undefined : `Control+Alt+${ordinal}`}
        aria-description={attention ? terminalBellLabel : undefined}
        onClick={onSelect}
        // A middle press neither focuses the row nor starts scrolling, and its click closes a row that closes.
        onMouseDown={(event) => event.button === 1 && event.preventDefault()}
        onAuxClick={(event) => {
          if (event.button !== 1 || !onClose) return;
          event.preventDefault();
          onClose();
        }}
        data-tooltip={titled ? iconTooltip : tooltip}
        {...props}
      >
        <span className="nav-icon">{popped ? <Icon name="external" /> : icon}</span>
        <span className="nav-label" data-number={ordinal}>{label}</span>
        <span className="nav-meta">{meta}</span>
        {attention && bell}
      </button>
      <span className="row-actions">{actions}</span>
    </Tag>
  );
}
const closeTerminal = (terminal: TerminalSession) => void run('session', api.closeTerminal(terminal.id), terminal.connectionId);
function closeTerminalHint(id: string) {
  // A host browser can close its own window before the page sees this shortcut.
  const selection = store.selection;
  return store.state.capabilities.embeddedBrowser && selection?.kind === 'terminal' && selection.id === id ? keyHint('Ctrl+Shift+W') : undefined;
}
/** Whether a terminal or VNC tab has closed while its connection stays connected, so that it can reconnect. */
const reconnectable = (item: TerminalSession | VncSession) =>
  ('host' in item ? item : terminalState(item)).status === 'closed' &&
  connectionOf(item.connectionId)?.status === 'connected';
function TerminalRow({ terminal }: { terminal: TerminalSession }) {
  const name = terminalName(terminal),
    state = terminalState(terminal),
    current = store.selection?.kind === 'terminal' && store.selection.id === terminal.id;
  return (
    <Row
      tag="div"
      kind="terminal"
      id={terminal.id}
      label={name}
      current={current ? 'page' : undefined}
      attention={terminalNeedsAttention(terminal.id)}
      meta={reconnectable(terminal) ? (failed(state) ? 'Failed' : 'Closed') : ''}
      data-status={state.status}
      data-failed={failed(state) ? '' : undefined}
      icon={<Icon name="terminal" />}
      onSelect={() => select({ kind: 'terminal', id: terminal.id })}
      onClose={() => closeTerminal(terminal)}
      actions={[
        !current && reconnectable(terminal) && <IconButton
          key="reconnect"
          icon="reload"
          label={`Reconnect ${name}`}
          onClick={() => reconnectTerminal(terminal)}
        />,
        <IconButton
          key="close"
          icon="close"
          label={`Close ${name}`}
          tooltip="Close Terminal"
          shortcut={closeTerminalHint(terminal.id)}
          className="row-close"
          onClick={() => closeTerminal(terminal)}
        />,
      ]}
    />
  );
}
function FilesRow({ files }: { files: import('../shared').FilesTab }) {
  const name = filesName(files);
  const path = remotePaths.get(files.id);
  const current = store.selection?.kind === 'files' && store.selection.id === files.id;
  const close = () => void run('session', api.closeFiles(files.connectionId, files.id), files.connectionId);
  return <Row tag="div" kind="files" id={files.id} label={name} current={current ? 'page' : undefined}
    tooltip={path} iconTooltip={files.saved?.name && path ? `${name} · ${path}` : path}
    icon={<Icon name="folder" />} onSelect={() => select({ kind: 'files', id: files.id })} onClose={close}
    actions={[<IconButton key="close" icon="close" label={`Close ${name}`} className="row-close" onClick={close} />]} />;
}

function VncRow({ vnc }: { vnc: VncSession }) {
  const name = vncName(vnc),
    closed = reconnectable(vnc),
    current = store.selection?.kind === 'vnc' && store.selection.id === vnc.id;
  return (
    <Row
      tag="div"
      kind="vnc"
      id={vnc.id}
      label={name}
      current={current ? 'page' : undefined}
      meta={closed ? 'Closed' : ''}
      data-status={vncStatus(vnc)}
      icon={<Icon name="display" />}
      onSelect={() => select({ kind: 'vnc', id: vnc.id })}
      onClose={() => closeVnc(vnc)}
      actions={[
        closed && !current && <IconButton key="reconnect" icon="reload" label={`Reconnect ${name}`} onClick={() => reconnectVnc(vnc)} />,
        <IconButton
          key="close"
          icon="close"
          label={`Close ${name}`}
          tooltip="Close VNC"
          className="row-close"
          onClick={() => closeVnc(vnc)}
        />,
      ]}
    />
  );
}
const toggleMute = (workspace: Workspace, tab: BrowserTab) =>
  void run('browser', api.browser(workspace.id, 'mute', tab.id), workspace.connectionId);
/** Closes tabs of a session one after another; the one kept takes the place of the active tab if that closes. */
function closeTabs(workspace: Workspace, kept: BrowserTab, closing: BrowserTab[]) {
  if (closing.some((tab) => tab.id === activeTab(workspace)?.id)) activateTab(workspace.id, kept.id);
  void run('browser', (async () => { for (const tab of closing) await api.browser(workspace.id, 'close', tab.id); })(), workspace.connectionId);
}
const closeTab = (workspace: Workspace, tab: BrowserTab) => void run('browser', api.browser(workspace.id, 'close', tab.id), workspace.connectionId);
const closeSession = (workspace: Workspace) => void run('browser', api.browser(workspace.id, 'close-workspace'), workspace.connectionId);
const shownSession = (workspace: Workspace) => store.selection?.kind === 'browser' && store.selection.id === workspace.id;
const shownTab = (workspace: Workspace, tab: BrowserTab) => shownSession(workspace) && activeTab(workspace)?.id === tab.id;
/** The commands of a tab's row besides those that move it. */
function tabMenu(workspace: Workspace, tab: BrowserTab): UnitMenu {
  const act = (action: BrowserAction, url?: string) => void run('browser', api.browser(workspace.id, action, tab.id, url), workspace.connectionId);
  const tabs = sessionTabs(workspace), below = tabs.slice(tabs.findIndex((item) => item.id === tab.id) + 1);
  const current = shownTab(workspace, tab);
  return {
    actions: menuGroups(
      [
        { label: 'Reload', icon: 'reload', shortcut: current ? pageHint('reload') : undefined, disabled: !tab.url, action: () => act('reload') },
        { label: 'Duplicate Tab', disabled: !pageAddress(tab.url), action: () => act('new', tab.url) },
        { label: 'Copy Address', icon: 'link', disabled: !tab.url, action: () => void run('browser', api.copy(tab.url), workspace.connectionId) },
        ...(store.state.capabilities.externalBrowser ? [{ label: 'Open in External Browser', icon: 'external' as const, disabled: !/^https?:/i.test(tab.url), action: () => act('external') }] : []),
      ],
      [{ label: tab.muted ? 'Unmute Tab' : 'Mute Tab', icon: tab.muted ? 'volume' : 'volume-off', action: () => toggleMute(workspace, tab) }],
      [{ label: 'Reopen Closed Tab', shortcut: shownSession(workspace) ? keyHint('CmdOrCtrl+Shift+T') : undefined, disabled: !workspace.closedTabs, action: () => act('reopen') }],
    ),
    closing: [
      { label: 'Close Tab', icon: 'close', shortcut: current ? keyHint('CmdOrCtrl+W') : undefined, action: () => closeTab(workspace, tab) },
      { label: 'Close Other Tabs', disabled: tabs.length < 2, action: () => closeTabs(workspace, tab, tabs.filter((item) => item.id !== tab.id)) },
      { label: horizontal() ? 'Close Tabs to the Right' : 'Close Tabs Below', disabled: !below.length, action: () => closeTabs(workspace, tab, below) },
    ],
  };
}
function TabRow({
  workspace,
  tab,
  outer = {},
  tag,
}: {
  workspace: Workspace;
  tab: BrowserTab;
  outer?: React.HTMLAttributes<HTMLElement>;
  tag?: 'li' | 'div';
}) {
  const title = tab.title,
    state = tab.certificate ? 'certificate' : tab.loading ? 'loading' : tab.error ? 'error' : 'idle';
  const favicon = state === 'idle' ? faviconOf(tab.id) : undefined;
  const sound = tab.audible || tab.muted;
  const current = shownTab(workspace, tab);
  return (
    <Row
      tag={tag}
      outer={outer}
      kind="tab"
      id={tab.id}
      data-workspace={workspace.id}
      label={title}
      tooltip={workspace.application ? undefined : tab.url || undefined}
      aria-description={workspace.application ? undefined : tab.url || undefined}
      data-state={state}
      current={current ? 'page' : undefined}
      icon={
        state === 'loading' ? (
          <span className="spinner" />
        ) : favicon ? (
          <img className="favicon" src={favicon} alt="" draggable={false} onError={() => dropFavicon(tab.id)} />
        ) : (
          <Icon name={state === 'error' || state === 'certificate' ? 'alert' : workspace.application ? applicationIcon(workspace.application.application) : 'globe'} />
        )
      }
      onSelect={() => selectTab(workspace.id, tab.id)}
      onClose={() => closeTab(workspace, tab)}
      persistent={sound}
      actions={[
        sound && (
          <IconButton
            key="mute"
            icon={tab.muted ? 'volume-off' : 'volume'}
            label={`${tab.muted ? 'Unmute' : 'Mute'} ${title}`}
            tooltip={tab.muted ? 'Unmute Tab' : 'Mute Tab'}
            className="row-mute persistent"
            aria-pressed={tab.muted}
            onClick={() => toggleMute(workspace, tab)}
          />
        ),
        <IconButton
          key="close"
          icon="close"
          label={`Close Tab ${title}`}
          tooltip="Close Tab"
          shortcut={current && !workspace.application ? keyHint('CmdOrCtrl+W') : undefined}
          className="row-close"
          onClick={() => closeTab(workspace, tab)}
        />,
      ]}
    />
  );
}
/** The browser session whose name is being edited. */
let renaming: string | undefined;
export const renamingSession = () => renaming;
export function renameSession(id: string) {
  renaming = id;
  render();
}
function SessionName({ workspace }: { workspace: Workspace }) {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = (name?: string) => {
    if (renaming !== workspace.id) return;
    renaming = undefined;
    render();
    if (name !== undefined && store.state.workspaces.some((w) => w.id === workspace.id))
      void run('browser', api.renameBrowser(workspace.id, name.replace(/[\x00-\x1f\x7f]/g, ' ')), workspace.connectionId);
  };
  return (
    <div className="row session-row">
      <input
        ref={field}
        className="input session-name"
        aria-label="Session Name"
        data-id={workspace.id}
        defaultValue={browserSessionName(workspace)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== 'Enter' && event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === 'Enter' ? event.currentTarget.value : undefined);
        }}
        // Switching to another window keeps the field open.
        onBlur={(event) => document.hasFocus() && finish(event.currentTarget.value)}
      />
    </div>
  );
}
/** Shows a browser session's first tab, or opens a tab in a session that has none. */
export function showSession(workspace: Workspace) {
  const first = sessionTabs(workspace)[0];
  if (first) selectTab(workspace.id, first.id);
  else void openBrowserTab(workspace.connectionId, workspace.id);
}
function Session({ workspace }: { workspace: Workspace }) {
  if (workspace.application) return <>{sessionTabs(workspace).map(tab => <TabRow key={tab.id} tag="div" workspace={workspace} tab={tab} />)}</>;
  return (
    <>
      {renaming === workspace.id ? <SessionName workspace={workspace} /> : <Row
        tag="div"
        className="session-row"
        kind="browser"
        id={workspace.id}
        label={browserSessionName(workspace)}
        current={store.selection?.kind === 'browser' && store.selection.id === workspace.id ? 'true' : undefined}
        icon={<Icon name="window" />}
        onSelect={() => showSession(workspace)}
        actions={[
          <IconButton
            key="new"
            icon="plus"
            label={`New Tab in ${browserSessionName(workspace)}`}
            tooltip="New Tab"
            shortcut={shownSession(workspace) ? keyHint('CmdOrCtrl+T') : undefined}
            className="row-new"
            onClick={() => void openBrowserTab(workspace.connectionId, workspace.id)}
          />,
          <IconButton
            key="close"
            icon="close"
            label={`Close ${browserSessionName(workspace)}`}
            tooltip="Close Browser"
            className="row-close"
            onClick={() => closeSession(workspace)}
          />,
        ]}
      />}
      <ul className="tab-items">
        {sessionTabs(workspace).map((tab) => (
          <TabRow
            key={tab.id}
            workspace={workspace}
            tab={tab}
            outer={orderable(`tabs:${workspace.id}`, tab.id, tabMenu(workspace, tab))}
          />
        ))}
      </ul>
    </>
  );
}
/** Something a connection can open: a kind of item, or an application, which opens in a browser session. */
type Addition = { name: string; icon: IconName; application?: boolean; asks?: boolean; shortcut?: string; open(): void };
/** What a connection can open, by what the window can show and what the host has installed, in groups. */
function additions(connection: Connection): Addition[][] {
  const id = connection.id,
    { embeddedBrowser, vnc } = store.state.capabilities;
  const profile = store.state.profiles.find(p => p.id === connection.profileId);
  const saved = profile?.tabs?.map((tab): Addition => ({
    name: tab.name, application: true,
    icon: savedTabIcon(tab),
    open: () => void openSavedTab(profile.id, tab.id, id),
  }));
  return [
    [
      { name: 'Terminal', icon: 'terminal', shortcut: embeddedBrowser && id === currentConnection() && (store.selection?.kind === 'terminal' || store.selection?.kind === 'connection') ? keyHint('Ctrl+Shift+T') : undefined, open: () => void openTerminal(id) },
      { name: 'Files', icon: 'folder', open: () => void openFiles(id) },
      ...(embeddedBrowser ? [{ name: 'Browser', icon: 'window', open: () => void openBrowser(id) } satisfies Addition] : []),
      ...(vnc ? [{ name: 'VNC', icon: 'display', asks: true, open: () => openNewVnc(id) } satisfies Addition] : []),
    ],
    connection.availableApplications.map(app => ({
      name: applications[app].name, icon: applicationIcon(app), application: true, open: () => void openApplication(id, app),
    })),
    saved ?? [],
  ];
}
/**
 * How an addition is named: by its noun alone in the Add menu, and elsewhere as New and the noun, unless it is an
 * application. One that asks for more before it opens ends in an ellipsis.
 */
const additionLabel = ({ name, application, asks }: Addition, terse: boolean) => `${terse || application ? '' : 'New '}${name}${asks ? '…' : ''}`;
const additionItems = (connection: Connection, terse: boolean, disabled = false): MenuItem[] =>
  menuGroups(...additions(connection).map((group) => group.map((addition) => ({ label: additionLabel(addition, terse), icon: addition.icon, shortcut: disabled ? undefined : addition.shortcut, disabled, action: addition.open }))));
/** Opens the add menu for a connection. */
export function AddButton({ connection }: { connection: Connection }) {
  return (
    <IconButton
      icon="plus"
      label={`Add ${connection.label}`}
      tooltip="Add"
      responsiveLabel
      className="connection-add"
      hidden={connection.status !== 'connected'}
      aria-haspopup="menu"
      onClick={(event) => openMenu(event.currentTarget, additionItems(connection, true), { stale: connectionChanges(connection.id) })}
    />
  );
}
/** The buttons that change a connection's state: disconnect or cancel, reconnect and remove. */
export function ConnectionTools({ connection }: { connection: Connection }) {
  const id = connection.id;
  const control = (label: string) => `${label} ${connection.label}`;
  const ending = connection.status === 'connecting' ? 'Cancel' : 'Disconnect';
  return (
    <span key={id} className="connection-tools">
      <IconButton
        icon="power"
        label={control(ending)}
        tooltip={ending}
        responsiveLabel
        className="connection-disconnect"
        hidden={connection.status === 'closed'}
        onClick={() => disconnect(id)}
      />
      <IconButton
        icon="reload"
        label={control('Reconnect')}
        tooltip="Reconnect"
        responsiveLabel
        className="connection-reconnect"
        data-focus-group={store.selection?.kind === 'terminal' ? 'reconnect' : undefined}
        hidden={connection.status !== 'closed'}
        onClick={() => void reconnect(id)}
      />
      <IconButton
        icon="close"
        label={control('Remove')}
        tooltip="Remove"
        responsiveLabel
        className="connection-remove"
        hidden={connection.status !== 'closed'}
        onClick={() => void removeConnection(id)}
      />
    </span>
  );
}
/** The commands of an item's entry besides those that move it. */
function entryMenu({ terminal, files, vnc, workspace }: Group['entries'][number], connectionId: string): UnitMenu {
  if (files) return { connectionId, actions: [], closing: [{ label: 'Close', action: () => void run('session', api.closeFiles(connectionId, files.id), connectionId) }] };
  if (terminal) {
    const others = store.state.terminals.filter((t) => t.connectionId === connectionId && t.id !== terminal.id);
    return {
      connectionId,
      actions: reconnectable(terminal) ? [{ label: 'Reconnect', icon: 'reload', action: () => reconnectTerminal(terminal) }] : [],
      closing: [
        { label: 'Close', icon: 'close', shortcut: closeTerminalHint(terminal.id), action: () => closeTerminal(terminal) },
        { label: 'Close Other Terminals', disabled: !others.length, action: () => others.forEach(closeTerminal) },
      ],
    };
  }
  if (vnc) {
    const others = store.state.vncs.filter((v) => v.connectionId === connectionId && v.id !== vnc.id);
    return {
      connectionId,
      actions: reconnectable(vnc) ? [{ label: 'Reconnect', icon: 'reload', action: () => reconnectVnc(vnc) }] : [],
      closing: [
        { label: 'Close', icon: 'close', action: () => closeVnc(vnc) },
        { label: 'Close Other VNC Sessions', disabled: !others.length, action: () => others.forEach(closeVnc) },
      ],
    };
  }
  if (!workspace) return {};
  if (workspace.application) {
    const tab = workspace.tabs[0];
    return { closing: tab ? [{ label: 'Close', icon: 'close', action: () => closeTab(workspace, tab) }] : [] };
  }
  return {
    actions: [
      { label: 'New Tab', icon: 'plus', shortcut: shownSession(workspace) ? keyHint('CmdOrCtrl+T') : undefined, action: () => void openBrowserTab(workspace.connectionId, workspace.id) },
      { label: 'Rename', action: () => renameSession(workspace.id) },
    ],
    closing: [{ label: 'Close', icon: 'close', action: () => closeSession(workspace) }],
  };
}
/** A connection's terminals and browser sessions with their tabs, in the order the user gave them. */
export function ConnectionItems({ group: { connection, entries } }: { group: Group }) {
  return (
    <ul className="connection-items">
      {entries.map((entry) => (
        <li
          key={entry.key}
          className={entry.workspace && !entry.workspace.application ? 'session' : 'row-entry'}
          {...orderable(`items:${connection.id}`, entry.key, entryMenu(entry, connection.id))}
          style={colorStyle(entry.workspace && sessionColor(entry.workspace))}
        >
          {entry.terminal ? <TerminalRow terminal={entry.terminal} /> : entry.files ? <FilesRow files={entry.files} /> : entry.vnc ? <VncRow vnc={entry.vnc} /> : <Session workspace={entry.workspace!} />}
        </li>
      ))}
    </ul>
  );
}
/**
 * A connection's pinned pages. A `compact` list
 * shows them by their icons and names them in their tooltips.
 */
export function ConnectionPages({ connection, compact = false }: { connection: Connection; compact?: boolean }) {
  const { count, error, ring } = transferIndicator(connection);
  const compactCount = useContext(LabelTitles) || compact;
  const title = count ? `Transfers (${count})` : pageName.transfers;
  const page = (kind: 'remote' | 'transfers' | 'monitor' | 'details', icon: IconName, open: () => void) => (
    <li className={`pinned-entry ${kind}-entry`}>
      <Row
        tag="div"
        kind={kind}
        id={connection.id}
        label={pageName[kind]}
        tooltip={compact ? kind === 'transfers' ? title : pageName[kind] : undefined}
        iconTooltip={kind === 'transfers' ? title : undefined}
        icon={kind === 'transfers' && count ? <>
          {compactCount ? <span className="transfer-count" style={{ scale: `${Math.min(1, 3 / String(count).length)} 1` }}>{count}</span> : <Icon name={icon} />}
          {ring}
        </> : <Icon name={icon} />}
        aria-description={kind === 'transfers' && error ? 'Failed transfers' : undefined}
        data-failed={kind === 'transfers' && error ? '' : undefined}
        meta={kind === 'transfers' && !compactCount && count ? String(count) : undefined}
        draggable={false}
        actions={[]}
        current={store.selection?.kind === kind && store.selection.id === connection.id ? 'page' : undefined}
        onSelect={open}
      />
    </li>
  );
  return (
    <ul className="connection-pages">
      {remoteVisible(connection) && page('remote', 'sessions', () => select({ kind: 'remote', id: connection.id }))}
      {page('transfers', 'transfers', () => select({ kind: 'transfers', id: connection.id }))}
      {page('monitor', 'monitor', () => select({ kind: 'monitor', id: connection.id }))}
      {page('details', 'info', () => openDetails(connection.id))}
    </ul>
  );
}
/**
 * Every item of a connection, each browser tab by itself and each browser session in a group of its own: the session by
 * its name, which shows it as its name in the list does, and then its tabs, which name their session for assistive
 * technology. Sessions that share a name take numbers in list order. Tabs that share a title show their addresses after
 * it, wrapping to show them whole, and tabs of a session that still share a label take numbers.
 */
function itemsMenu({ entries, connection }: Group): MenuItem[] {
  const ordinals = itemOrdinals(connection.id);
  const selection = store.selection;
  const shown = (kind: 'terminal' | 'files' | 'vnc' | 'browser', id: string) => (selection?.kind === kind && selection.id === id) || undefined;
  const shortcut = (kind: string, id: string) => {
    const ordinal = ordinals.get(`${kind}:${id}`);
    return ordinal === undefined ? undefined : keyHint(`Ctrl+Alt+${ordinal}`);
  };
  const groups: MenuItem[][] = [];
  let loose: MenuItem[] | undefined;
  const sessions = entries.flatMap(({ workspace }) => (workspace && !workspace.application ? [workspace] : []));
  const names = distinctLabels(sessions.map(browserSessionName));
  const titles = sessions.flatMap(sessionTabs).map((tab) => tab.title || tab.url);
  const shared = new Set(titles.filter((title, index) => titles.indexOf(title) !== index));
  for (const { terminal, files, vnc, workspace } of entries) {
    const application = workspace?.application;
    if (workspace && !application) {
      loose = undefined;
      const name = names[sessions.indexOf(workspace)];
      const tabs = sessionTabs(workspace);
      const addressed = tabs.map((tab) => Boolean(tab.title && tab.url && shared.has(tab.title)));
      const labels = distinctLabels(tabs.map((tab, index) => (addressed[index] ? `${tab.title} · ${tab.url}` : tab.title || tab.url)));
      groups.push([
        { label: name, icon: 'window', color: workspace.color, action: () => showSession(workspace) },
        ...tabs.map((tab, index) => ({
          label: labels[index],
          wrap: addressed[index],
          description: name,
          icon: 'globe' as const,
          color: workspace.color,
          checked: shownTab(workspace, tab) || undefined,
          shortcut: shortcut('tab', tab.id),
          action: () => selectTab(workspace.id, tab.id),
        })),
      ]);
      continue;
    }
    if (!loose) groups.push((loose = []));
    if (terminal) {
      const attention = terminalNeedsAttention(terminal.id);
      loose.push({ label: terminalName(terminal), icon: 'terminal', attention, description: attention ? terminalBellLabel : undefined, shortcut: shortcut('terminal', terminal.id), checked: shown('terminal', terminal.id), action: () => select({ kind: 'terminal', id: terminal.id }) });
    } else if (files) loose.push({ label: filesName(files), icon: 'folder', shortcut: shortcut('files', files.id), checked: shown('files', files.id), action: () => select({ kind: 'files', id: files.id }) });
    else if (vnc) loose.push({ label: vncName(vnc), icon: 'display', shortcut: shortcut('vnc', vnc.id), checked: shown('vnc', vnc.id), action: () => select({ kind: 'vnc', id: vnc.id }) });
    else if (workspace && application)
      for (const tab of sessionTabs(workspace)) loose.push({ label: tab.title, icon: applicationIcon(application.application), shortcut: shortcut('tab', tab.id), checked: shownTab(workspace, tab) || undefined, action: () => selectTab(workspace.id, tab.id) });
  }
  return menuGroups(...groups);
}
/**
 * The room the list of every item, `menu`, takes in its row while it shows, which the items beside it have while it
 * does not: its width, its margins and the row's gap after it.
 */
export function itemsMenuRoom(menu: Element | null | undefined) {
  const width = menu?.getBoundingClientRect().width;
  if (!menu || !width) return 0;
  let row = menu.parentElement!;
  while (getComputedStyle(row).display === 'contents') row = row.parentElement!;
  const style = getComputedStyle(menu);
  return width + parseFloat(style.marginLeft) + parseFloat(style.marginRight) + (parseFloat(getComputedStyle(row).columnGap) || 0);
}
/** Lists every item of a connection, for a list that runs past its room; choosing one shows it. */
export function ItemsMenuButton({ group }: { group: Group }) {
  const attention = connectionNeedsAttention(group.connection.id);
  return (
    <IconButton
      icon="down"
      label="List All Items"
      className="items-menu"
      aria-haspopup="menu"
      aria-description={attention ? terminalBellLabel : undefined}
      onClick={(event) => openMenu(event.currentTarget, itemsMenu(group), { stale: connectionChanges(group.connection.id) })}
    >
      {attention && bell}
    </IconButton>
  );
}
/** A connection's status, label and current problem, as the head of its entry shows them. */
function ConnectionName({ connection }: { connection: Group['connection'] }) {
  return (
    <span className="connection-name">
      <span className="status-dot" role="img" aria-label={statusText(connection)} data-status={connection.status} data-failed={failed(connection) ? '' : undefined} />
      <span className="connection-label">{connection.label}</span>
      {hasOtherError(connection.id) && (
        <span className="connection-alert" role="img" aria-label="Error">
          <Icon name="alert" />
        </span>
      )}
    </span>
  );
}
/**
 * Every connection as a compact button, for themes that list a connection's items elsewhere. Choosing one returns to
 * what it last showed. Its menu holds the commands of a connection's entry. `current` is the connection in view.
 */
export function ConnectionChips({ current }: { current?: string }) {
  return (
    <ul className="connection-chips">
      {groups().map(({ connection }) => {
        const id = connection.id,
          connected = connection.status === 'connected',
          closed = connection.status === 'closed',
          attention = current !== id && connectionNeedsAttention(id);
        return (
          <li
            key={id}
            className="connection-chip"
            data-kind="connection"
            data-id={id}
            data-status={connection.status}
            {...orderable('connections', id, {
              connectionId: id,
              actions: menuGroups(
                additionItems(connection, false, !connected),
                [
                  ...(closed ? [{ label: 'Reconnect', icon: 'reload' as const, action: () => void reconnect(id) }] : []),
                  { label: pageName.details, icon: 'info', action: () => void openDetails(id) },
                ],
              ),
              closing: [
                ...(closed ? [] : [{ label: connected ? 'Disconnect' : 'Cancel', icon: 'power' as const, action: () => disconnect(id) }]),
                { label: 'Remove', icon: 'close', disabled: !closed, action: () => void removeConnection(id) },
              ],
            })}
          >
            <button
              type="button"
              className="connection-titles"
              data-id={id}
              data-tooltip={connection.label}
              aria-current={current === id ? 'true' : undefined}
              aria-description={attention ? terminalBellLabel : undefined}
              onClick={() => revisit(id)}
            >
              <Identicon seed={connection.profileId ?? destinationSeed(connection.host, connection.username)} />
              <ConnectionName connection={connection} />
              {attention && bell}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
/**
 * A region of navigation: arrow keys along the theme's axis, Home and End move among its items, focus lost inside it
 * stays in it, and a selected connection's button takes focus when the view asks for it.
 */
export function NavGroup({ name, className, children }: { name: string; className?: string; children: ReactNode }) {
  const region = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () =>
      onViewActivated(() => {
        const selection = store.selection;
        if (selection?.kind === 'connection')
          region.current
            ?.querySelector<HTMLElement>(`[data-kind="connection"][data-id="${CSS.escape(selection.id)}"] .connection-titles`)
            ?.focus();
      }),
    [],
  );
  return (
    <div
      ref={region}
      className={className}
      data-focus-group={name}
      data-focus-items={navItems}
      onKeyDown={(event) => {
        const items = [...region.current!.querySelectorAll<HTMLElement>(navItems)].filter((item) => item.offsetParent !== null);
        const across = horizontal();
        const key = across ? ({ ArrowLeft: 'ArrowUp', ArrowRight: 'ArrowDown', ArrowUp: '', ArrowDown: '' }[event.key] ?? event.key) : event.key;
        if (key && moveFocus(items, key)) event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}
