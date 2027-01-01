import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { windowAction, dock, finishReturns } from './windows';
import type { Row } from './store';
import { browserSessionName } from '../shared';
import { Button, Icon, IconButton, colorStyle, keyHint } from './ui';
import { detached, popouts, type Popout, api, run, store, select, showConnect, connectionOf, filesName, terminalName, activeTab, sessionColor, connectionStatus, statusText, failed, reconnect, onViewActivated, focusView, reconnectTerminal, terminalState, vncName } from './store';
import { vncStatus } from './vnc';
import { openSettings } from './settings';
import { openMenu } from './menu';
import { Overlay } from './overlay';
import { faviconOf, dropFavicon } from './tab-state';

/** What each page that belongs to no connection's items is called, in the bar over the view and on the page itself. */
export const pageName = { connect: 'Connect', remote: 'Remote Sessions', transfers: 'Transfers', monitor: 'System Monitor', details: 'Connection Details' } as const;
export function viewContext(row?: Row) {
  const selection = row ?? store.selection;
  const terminal =
    selection?.kind === 'terminal' ? store.state.terminals.find((t) => t.id === selection.id) : undefined;
  const files = selection?.kind === 'files' ? store.state.files.find(tab => tab.id === selection.id) : undefined;
  const vnc = selection?.kind === 'vnc' ? store.state.vncs.find((v) => v.id === selection.id) : undefined;
  const workspace =
    selection?.kind === 'browser' ? store.state.workspaces.find((w) => w.id === selection.id) : undefined;
  const owner = connectionOf(
    terminal?.connectionId ?? files?.connectionId ?? vnc?.connectionId ?? workspace?.connectionId ?? (selection?.kind === 'connection' || selection?.kind === 'remote' || selection?.kind === 'transfers' || selection?.kind === 'monitor' || selection?.kind === 'details' ? selection.id : ''),
  );
  const tab = workspace && (row?.tab ? workspace.tabs.find(tab => tab.id === row.tab) : activeTab(workspace));
  const name = terminal
    ? terminalName(terminal)
    : files ? filesName(files)
    : vnc
      ? vncName(vnc)
    : workspace
      ? tab?.title || browserSessionName(workspace)
      : selection?.kind === 'remote' || selection?.kind === 'transfers' || selection?.kind === 'monitor' || selection?.kind === 'details'
        ? pageName[selection.kind]
        : selection?.kind === 'connect'
          ? pageName.connect
          : '';
  return { terminal, files, vnc, workspace, tab, owner, name };
}
export function Brand() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" width="20" height="20" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="6.5" fill="var(--brand-plate)" />
      <path d="M8 9V5h4v3h2V5h4v3h2V5h4v4l-2 3v10l-6 6-6-6V12Z" fill="var(--brand-tower)" />
      <path d="M10 12h12M10 22h12" fill="none" stroke="var(--brand-glyph)" strokeWidth="1.5" />
      <path d="M13 14v5m6-5v5" stroke="var(--brand-glyph)" strokeWidth="2" />
    </svg>
  );
}
/** The brand's mark as the way to the home page, which is current while nothing is selected; `children` follow the mark. */
export function HomeButton({ children }: { children?: ReactNode }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => onViewActivated(() => { if (!store.selection) button.current?.focus(); }), []);
  return (
    <button
      ref={button}
      type="button"
      className="home-button"
      aria-label="Home"
      data-tooltip="Home"
      aria-current={store.selection ? undefined : 'page'}
      onClick={() => select(undefined)}
    >
      <Brand />
      {children}
    </button>
  );
}
/** The window's title, which names what is in view. */
export function windowTitle(row?: Row) {
  const { owner, name, terminal, files, vnc, workspace } = viewContext(row);
  if (owner && name && (terminal || files || vnc || workspace)) return `${name} · ${owner.label} — Bartizan`;
  if (owner) return `${owner.label}${name ? ` · ${name}` : ''} — Bartizan`;
  return name ? `${name} — Bartizan` : 'Bartizan';
}
/**
 * Names what is in view and labels the view; every theme shows it once while a connection is in view, and for a page of
 * its own, such as Connect, it names the page alone, without a connection's status. Without `marker` it is the heading
 * alone, without the status or icon before it, for a theme that shows those elsewhere.
 */
export function ContextTitle({ marker = true, row }: { marker?: boolean; row?: Row }) {
  const { terminal, vnc, workspace, tab, owner, name } = viewContext(row);
  const desktop = vnc && owner?.status === 'connected' && vncStatus(vnc);
  const status = desktop || owner?.status;
  const description = desktop === 'closed' ? 'Closed' : desktop === 'connecting' ? 'Connecting…' : owner && statusText(owner);
  const showMarker = workspace || (owner && !failed(owner) && (!terminal || terminalState(terminal).status === 'connected'));
  const favicon = tab && !tab.loading && !tab.error && !tab.certificate ? faviconOf(tab.id) : undefined;
  return (
    <>
      {marker && (
        <span className="titlebar-marker" role="img" aria-label={description} hidden={!showMarker} style={colorStyle(workspace && sessionColor(workspace))}>
          {tab && favicon ? <img className="favicon" src={favicon} alt="" draggable={false} onError={() => dropFavicon(tab.id)} /> : workspace ? <Icon name="window" /> : <span className="status-dot" data-status={status} />}
        </span>
      )}
      <div className="titlebar-titles" hidden={!owner && !name}>
        <h1 className="titlebar-heading" id="view-title">
          <span className="titlebar-group" hidden={!owner}>
            {owner?.label}
          </span>
          <span className="titlebar-item" hidden={!name}>
            {name}
          </span>
        </h1>
      </div>
    </>
  );
}
/** Announce changes within a terminal, without announcing a switch between terminals. */
export function TerminalStatus({ row }: { row?: Row }) {
  const { terminal, owner } = viewContext(row);
  const previous = useRef<string>(undefined);
  useLayoutEffect(() => { previous.current = terminal?.id; });
  if (!terminal || !owner) return null;
  const state = terminalState(terminal);
  const disconnected = owner.status === 'closed';
  const label = state.status === 'connected' ? '' : state.status === 'connecting' ? 'Connecting…'
    : disconnected ? connectionStatus(owner) : failed(state) ? 'Terminal failed' : 'Terminal closed';
  const retryTerminal = state.status === 'closed' && owner.status === 'connected';
  return (
    <span className={label ? 'terminal-status' : 'visually-hidden'}>
      <span className="terminal-status-label" role="status" aria-live={previous.current === terminal.id ? 'polite' : 'off'}>{label}</span>
      {retryTerminal && (
        <IconButton icon="reload" label="Reconnect Terminal" onClick={() => {
          reconnectTerminal(terminal);
          focusView();
        }} />
      )}
    </span>
  );
}

export function ContextActions({ collapsed = false }: { collapsed?: boolean }) {
  const owner = collapsed ? viewContext().owner : undefined;
  return (
    <div className="titlebar-actions">
      <FullscreenButton />
      {owner?.status === 'closed' && <IconButton icon="reload" label="Reconnect" onClick={() => reconnect(owner.id)} />}
    </div>
  );
}
export function FullscreenButton() {
  const action = windowAction();
  return <>
    {action && <IconButton icon={action.icon} label={action.label} onClick={action.action} />}
    <IconButton icon="fullscreen" label="Toggle Fullscreen" shortcut="F11" className="fullscreen-button"
    onClick={() => void run('window', api.setFullscreen(store.fullscreen ? false : 'content'))}
    onContextMenu={event => {
      event.preventDefault();
      openMenu(event.currentTarget, [
        { label: 'Fullscreen Content', icon: 'fullscreen', disabled: store.fullscreen === 'content', action: () => void run('window', api.setFullscreen('content')) },
        { label: 'Fullscreen Window', icon: 'window', disabled: store.fullscreen === 'window', action: () => void run('window', api.setFullscreen('window')) },
      ]);
    }} />
  </>;
}
export function FullscreenHint() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(store.fullscreen === 'content');
    const timer = setTimeout(() => setVisible(false), 4000);
    return () => clearTimeout(timer);
  }, [store.fullscreen]);
  const hint = visible && store.fullscreen === 'content' ? <div className="fullscreen-hint" role="status">Press F11 to exit fullscreen</div> : null;
  return store.state.capabilities.embeddedBrowser
    ? <Overlay name="fullscreen" place={({ width, height }) => hint ? { x: (innerWidth - width) / 2, y: 16, width, height } : undefined}>{hint}</Overlay>
    : hint && <div className="fullscreen-hint-position">{hint}</div>;
}
export function AppActions() {
  return <>
    <IconButton icon="settings" label="Settings" shortcut={keyHint('CmdOrCtrl+,')} aria-haspopup="dialog" onClick={openSettings} />
  </>;
}
/** The way to the Connect page, which is current while that page is in view. */
export function NewConnectionButton() {
  // The browser can reserve this shortcut for a private window.
  const shortcut = store.state.capabilities.embeddedBrowser ? keyHint('CmdOrCtrl+Shift+N') : undefined;
  return (
    <IconButton
      icon="plus"
      responsiveLabel
      label="New Connection"
      shortcut={shortcut}
      aria-current={store.selection?.kind === 'connect' ? 'page' : undefined}
      onClick={showConnect}
    />
  );
}

export function WindowFrames() {
  useLayoutEffect(finishReturns);
  const active = detached();
  return <>
    {active && <section className="view empty-state empty-view popped-placeholder">
      <span className="empty-mark"><Icon name="external" /></span>
      <p>Open in another window</p>
      <div className="empty-actions">
        <Button className="primary" onClick={() => api.popout(active.key, 'focus')}>Bring to Front</Button>
        <Button onClick={() => dock(active, true)}>Return to Main Window</Button>
      </div>
    </section>}
    {[...popouts.values()].map(child => createPortal(
      <Header child={child} />, child.content.ownerDocument.body, child.key))}
  </>;
}
function Header({ child }: { child: Popout }) {
  const title = windowTitle(child.row);
  useLayoutEffect(() => { child.content.ownerDocument.title = title; }, [child, title]);
  return <header className="popout-header" hidden={child.fullscreen}>
    <div className="popout-context">
      <ContextTitle row={child.row} marker={store.state.settings.ui.theme !== 'tabs'} />
    </div>
    <TerminalStatus row={child.row} />
    <IconButton icon="window" label="Return to Main Window" onClick={() => dock(child, true)} />
    <IconButton icon="fullscreen" label="Toggle Fullscreen" shortcut="F11" onClick={() => api.popout(child.key, 'fullscreen')} />
  </header>;
}
