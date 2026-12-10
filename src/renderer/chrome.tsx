import { useEffect, useState, type ReactNode } from 'react';
import { browserSessionName } from '../shared';
import { Icon, IconButton, colorStyle, keyHint } from './ui';
import { api, run, store, select, showConnect, connectionOf, terminalName, activeTab, sessionColor, statusText, failed, reconnect, reconnectTerminal, terminalState, vncName } from './store';
import { reconnectVnc, vncStatus } from './vnc';
import { openSettings } from './settings';
import { openMenu } from './menu';
import { Overlay } from './overlay';
import { faviconOf, dropFavicon } from './tab-state';

/** What each page that belongs to no connection's items is called, in the bar over the view and on the page itself. */
export const pageName = { connect: 'Connect', remote: 'Remote Sessions', details: 'Connection Details' } as const;
/**
 * What is in view: the selected terminal, VNC tab or browser session, the connection that owns it, and the item whose
 * status describes it, which is the connection while that is connecting or has failed.
 */
export function viewContext() {
  const selection = store.selection;
  const terminal =
    selection?.kind === 'terminal' ? store.state.terminals.find((t) => t.id === selection.id) : undefined;
  const vnc = selection?.kind === 'vnc' ? store.state.vncs.find((v) => v.id === selection.id) : undefined;
  const workspace =
    selection?.kind === 'browser' ? store.state.workspaces.find((w) => w.id === selection.id) : undefined;
  const owner = connectionOf(
    terminal?.connectionId ?? vnc?.connectionId ?? workspace?.connectionId ?? (selection?.kind === 'connection' || selection?.kind === 'remote' || selection?.kind === 'details' ? selection.id : ''),
  );
  const name = terminal
    ? terminalName(terminal)
    : vnc
      ? vncName(vnc)
    : workspace
      ? activeTab(workspace)?.title || browserSessionName(workspace)
      : selection?.kind === 'remote' || selection?.kind === 'details'
        ? pageName[selection.kind]
        : selection?.kind === 'connect'
          ? pageName.connect
          : '';
  const item = terminal ? terminalState(terminal) : vnc && { status: vncStatus(vnc), exitCode: vnc.exitCode };
  const source = owner && (owner.status === 'connecting' || failed(owner)) || !item ? owner : item;
  return { terminal, vnc, workspace, owner, name, source };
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
  return (
    <button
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
export function windowTitle() {
  const { owner, name, terminal, vnc, workspace } = viewContext();
  if (owner && name && (terminal || vnc || workspace)) return `${name} · ${owner.label} — Bartizan`;
  if (owner) return `${owner.label}${name ? ` · ${name}` : ''} — Bartizan`;
  return name ? `${name} — Bartizan` : 'Bartizan';
}
/**
 * Names what is in view and labels the view; every theme shows it once while a connection is in view, and for a page of
 * its own, such as Connect, it names the page alone, without a connection's status. Without `marker` it is the heading
 * alone, without the status or icon before it, for a theme that shows those elsewhere.
 */
export function ContextTitle({ marker = true }: { marker?: boolean }) {
  const { workspace, owner, name, source } = viewContext();
  const tab = workspace && activeTab(workspace);
  const favicon = tab && !tab.loading && !tab.error && !tab.certificate ? faviconOf(tab.id) : undefined;
  return (
    <>
      {marker && (
        <span className="titlebar-marker" role="img" aria-label={source && statusText(source)} hidden={!owner} style={colorStyle(workspace && sessionColor(workspace))}>
          {tab && favicon ? <img className="favicon" src={favicon} alt="" draggable={false} onError={() => dropFavicon(tab.id)} /> : workspace ? <Icon name="window" /> : <span className="status-dot" data-status={source?.status} data-failed={source && failed(source) ? '' : undefined} />}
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
/** Fullscreen, and reconnecting what has closed in view. */
export function ContextActions() {
  const { terminal, vnc, owner } = viewContext();
  const closedTerminal = terminal && terminalState(terminal).status === 'closed' ? terminal : undefined;
  return (
    <div className="titlebar-actions">
      <FullscreenButton />
      <IconButton
        icon="reload"
        label="Reconnect"
        hidden={owner?.status !== 'closed'}
        onClick={() => owner && void reconnect(owner.id)}
      />
      <IconButton
        icon="reload"
        label="Reconnect Terminal"
        hidden={!closedTerminal || owner?.status !== 'connected'}
        onClick={() => closedTerminal && reconnectTerminal(closedTerminal)}
      />
      <IconButton
        icon="reload"
        label="Reconnect VNC"
        hidden={vnc?.status !== 'closed' || owner?.status !== 'connected'}
        onClick={() => vnc && reconnectVnc(vnc)}
      />
    </div>
  );
}
export function FullscreenButton() {
  return <IconButton icon="fullscreen" label="Toggle Fullscreen" shortcut="F11" className="fullscreen-button"
    onClick={() => void run('window', api.setFullscreen(store.fullscreen ? false : 'content'))}
    onContextMenu={event => {
      event.preventDefault();
      openMenu(event.currentTarget, [
        { label: 'Fullscreen Content', icon: 'fullscreen', disabled: store.fullscreen === 'content', action: () => void run('window', api.setFullscreen('content')) },
        { label: 'Fullscreen Window', icon: 'window', disabled: store.fullscreen === 'window', action: () => void run('window', api.setFullscreen('window')) },
      ]);
    }} />;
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
