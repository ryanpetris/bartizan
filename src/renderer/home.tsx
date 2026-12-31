import { useRef } from 'react';
import { browserSessionName, hostKeyMismatch } from '../shared';
import { Brand } from './chrome';
import { Button, Icon, keyHint, colorStyle } from './ui';
import {
  store,
  select,
  showConnect,
  groups,
  revisit,
  statusText,
  failed,
  endpointParts,
  filesName,
  remotePaths,
  terminalName,
  terminalState,
  sessionTabs,
  sessionColor,
  selectTab,
  vncName,
  applicationIcon,
  openTerminal,
  reconnect,
  remoteTerminal,
  type Group,
} from './store';
import { vncStatus } from './vnc';
import { showSession } from './nav';
import { openConnection } from './connection-form';
import { Identicon, destinationSeed } from './identicon';
import { hasOtherError } from './errors';
import { connectionNeedsAttention, terminalBellLabel, terminalNeedsAttention } from './terminal-attention';

const bell = <span className="terminal-bell" aria-hidden="true" />;
/** Connect's shortcut, which a host browser can reserve for a private window. */
const connectKey = () => (store.state.capabilities.embeddedBrowser ? keyHint('CmdOrCtrl+Shift+N') : undefined);

function ConnectButton({ primary }: { primary: boolean }) {
  return (
    <Button icon="plus" className={primary ? 'primary home-connect' : 'home-connect'} onClick={showConnect}>
      Connect
    </Button>
  );
}
/** Keyboard shortcuts for the window and its connection items, using the platform's key names. */
function Keys({ items }: { items: boolean }) {
  const key = connectKey(),
    embedded = store.state.capabilities.embeddedBrowser;
  const rows: [string, string][] = [
    ...(key ? [['Connect', key] as [string, string]] : []),
    ...(items
      ? [
          // A host browser takes Ctrl+Tab for its own tabs.
          ...(embedded ? [['Next connection item', keyHint('Ctrl+Tab')] as [string, string]] : []),
          ['Go to connection item', `${keyHint('Ctrl+Alt+1')}–9`] as [string, string],
        ]
      : []),
    ['Settings', keyHint('CmdOrCtrl+,')],
    ...(items ? [] : [['Fullscreen', 'F11'] as [string, string]]),
  ];
  return (
    <section className="home-section home-keys" aria-label="Keyboard shortcuts">
      <dl>
        {rows.map(([name, keys]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>
              <kbd>{keys}</kbd>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
/** A connection's items in navigation order, including each browser tab. */
function Items({ group: { connection, entries }, target }: { group: Group; target: string }) {
  const id = connection.id;
  const detached = (connection.remoteSessions?.sessions ?? []).filter(
    (session) => !session.attached && !session.error && !remoteTerminal(id, session),
  ).length;
  const chips = entries.flatMap(({ key, terminal, files, vnc, workspace }) => {
    if (terminal) {
      const attention = terminalNeedsAttention(terminal.id);
      return [
        <button
          type="button"
          key={key}
          className="home-item"
          data-closed={terminalState(terminal).status === 'closed' ? '' : undefined}
          aria-description={attention ? terminalBellLabel : undefined}
          onClick={() => select({ kind: 'terminal', id: terminal.id })}
        >
          <Icon name="terminal" />
          <span className="home-item-label">{terminalName(terminal)}</span>
          {attention && bell}
        </button>,
      ];
    }
    if (files) return [<button type="button" key={key} className="home-item" data-tooltip={remotePaths.get(files.id)} onClick={() => select({ kind: 'files', id: files.id })}>
      <Icon name="folder" /><span className="home-item-label">{filesName(files)}</span>
    </button>];
    if (vnc)
      return [
        <button
          type="button"
          key={key}
          className="home-item"
          data-closed={vncStatus(vnc) === 'closed' ? '' : undefined}
          onClick={() => select({ kind: 'vnc', id: vnc.id })}
        >
          <Icon name="display" />
          <span className="home-item-label">{vncName(vnc)}</span>
        </button>,
      ];
    if (!workspace) return [];
    const application = workspace.application,
      tabs = sessionTabs(workspace);
    const mark = application ? <Icon name={applicationIcon(application.application)} /> : <span className="home-swatch" aria-hidden="true" />,
      style = application ? undefined : colorStyle(sessionColor(workspace));
    // A browser session with no tabs shows as itself, opening a tab when chosen.
    if (!tabs.length && !application)
      return [
        <button type="button" key={key} className="home-item" style={style} onClick={() => showSession(workspace)}>
          {mark}
          <span className="home-item-label">{browserSessionName(workspace)}</span>
        </button>,
      ];
    return tabs.map((tab) => (
      <button
        type="button"
        key={tab.id}
        className="home-item"
        style={style}
        data-tooltip={application ? undefined : tab.url || undefined}
        aria-description={application ? undefined : [browserSessionName(workspace), tab.url].filter(Boolean).join(' · ')}
        onClick={() => selectTab(workspace.id, tab.id)}
      >
        {mark}
        <span className="home-item-label">{tab.title}</span>
      </button>
    ));
  });
  const empty = !chips.length && connection.status === 'connected';
  if (!chips.length && !detached && !empty) return null;
  return (
    <div className="home-items">
      {chips}
      {detached > 0 && (
        <button type="button" className="home-item remote" onClick={() => select({ kind: 'remote', id })}>
          <Icon name="sessions" />
          <span className="home-item-label">
            {detached} Detached {detached === 1 ? 'Session' : 'Sessions'}
          </span>
        </button>
      )}
      {empty && (
        <>
          <span className="home-nothing">Nothing Open</span>
          <Button icon="terminal" aria-description={target} onClick={() => void openTerminal(id)}>
            New Terminal
          </Button>
        </>
      )}
    </div>
  );
}
function Card({ group }: { group: Group }) {
  const press = useRef<{ x: number; y: number } | undefined>(undefined);
  const { connection } = group,
    id = connection.id,
    address = endpointParts(connection.host, connection.username, connection.port).text,
    target = connection.label === address ? address : `${connection.label} · ${address}`,
    failure = failed(connection),
    attention = connectionNeedsAttention(id);
  return (
    <li
      className="home-card"
      data-status={connection.status}
      onMouseDown={(event) => { press.current = { x: event.clientX, y: event.clientY }; }}
      onClick={(event) => {
        if ((event.target as Element).closest('button')) return;
        const dragged = press.current && (press.current.x !== event.clientX || press.current.y !== event.clientY);
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (dragged && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        revisit(id);
      }}
    >
      <div className="home-card-top">
        <button
          type="button"
          className="home-card-head"
          aria-label={`Show ${connection.label}`}
          aria-description={attention ? `${address} · ${terminalBellLabel}` : address}
          onClick={() => revisit(id)}
        >
          <span className="tile" aria-hidden="true">
            <Identicon seed={connection.profileId ?? destinationSeed(connection.host, connection.username)} />
          </span>
          <span className="home-card-titles">
            <span className="home-card-name">
              <span className="home-card-label">{connection.label}</span>
              {attention && bell}
              {hasOtherError(id) && (
                <span className="connection-alert" role="img" aria-label="Error">
                  <Icon name="alert" />
                </span>
              )}
            </span>
            <span className="home-card-endpoint mono" data-tooltip={address} data-tooltip-on-parent-focus="">{address}</span>
          </span>
        </button>
        <span className="home-state">
          <span className="status-dot" data-status={connection.status} data-failed={failure ? '' : undefined} />
          {statusText(connection)}
        </span>
        {connection.profileId && connection.failure === hostKeyMismatch && (
          <Button onClick={() => openConnection(connection.profileId, { fields: { 'trust.pinned': hostKeyMismatch } })}>
            Edit Host Keys
          </Button>
        )}
        {connection.status === 'closed' && (
          <Button icon="reload" aria-description={target} onClick={() => reconnect(id)}>
            Reconnect
          </Button>
        )}
      </div>
      {failure && <p className="home-reason">{connection.failure}</p>}
      <Items group={group} target={target} />
    </li>
  );
}
/**
 * The page in view while nothing is selected. Before the first connection it shows the brand, Connect,
 * and keyboard shortcuts; once there are connections, a compact brand over a card for each, in navigation order.
 */
export function Home() {
  const { profiles } = store.state,
    all = groups();
  return (
    <section className="view home-view" aria-labelledby="home-title" data-focus-group="home">
      {all.length ? (
        <div className="home-page" data-state="live">
          <header className="home-bar">
            <div className="home-brand">
              <Brand />
              <h1 className="home-title" id="home-title">
                Bartizan
              </h1>
            </div>
            <ConnectButton primary={false} />
          </header>
          <section className="home-section" aria-labelledby="home-connections">
            <h2 className="home-label" id="home-connections">
              Connections <span className="home-count">{all.length}</span>
            </h2>
            <ul className="home-cards">
              {all.map((group) => (
                <Card key={group.connection.id} group={group} />
              ))}
            </ul>
          </section>
        </div>
      ) : (
        <div className="home-page" data-state={profiles.length ? 'returning' : 'first'}>
          <header className="home-brand">
            <Brand />
            <h1 className="home-title" id="home-title">
              Bartizan
            </h1>
          </header>
          <div className="home-actions">
            <ConnectButton primary />
            {!profiles.length && (
              <Button icon="plus" onClick={() => openConnection()}>
                New Profile
              </Button>
            )}
          </div>
          <Keys items={profiles.length > 0} />
        </div>
      )}
    </section>
  );
}
