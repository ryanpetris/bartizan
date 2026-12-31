import { useState } from 'react';
import { type Connection, type RemoteSession } from '../shared';
import { store, connectionOf, remoteOpening, refreshRemoteSessions, resumeRemoteSessions, select } from './store';
import { Button, Icon, IconButton, type IconName } from './ui';
import { pageName } from './chrome';
import { Notice, Picker, type PickerRow } from './picker';
import { openMenu, connectionChanges } from './menu';
import { openKill } from './kill-session';

const actions: Record<RemoteSession['action'], { label: string; icon: IconName; standing: string }> = {
  goTo: { label: 'Go To', icon: 'forward', standing: 'open' },
  retry: { label: 'Retry', icon: 'reload', standing: 'error' },
  takeOver: { label: 'Take Over', icon: 'link', standing: 'attached' },
  resume: { label: 'Resume', icon: 'external', standing: 'detached' },
};
function detailOf(session: RemoteSession) {
  return session.error || [session.detail, session.terminalId && 'open here'].filter(Boolean).join(' · ');
}
const matches = (session: RemoteSession, query: string) =>
  [session.label, session.detail, session.group].some(field => field.toLowerCase().includes(query));

/** The page belongs to the connection in view, so each visit to it starts from that connection's whole list. */
export function RemoteSessions() {
  const connection = store.selection?.kind === 'remote' ? connectionOf(store.selection.id) : undefined;
  const state = connection?.remoteSessions;
  return connection && state ? <RemoteSessionsPage key={connection.id} connection={connection} state={state} /> : null;
}
/** The sessions a connection's host is running, each in the state it is in, and what resuming it would do. */
function RemoteSessionsPage({ connection, state }: { connection: Connection; state: NonNullable<Connection['remoteSessions']> }) {
  const [query, setQuery] = useState('');
  const busy = remoteOpening.has(connection.id);
  const narrowed = query.trim().toLowerCase();
  const open = (keys: string[], takeover: boolean) => void resumeRemoteSessions(connection.id, keys, takeover);
  const act = ({ terminalId, key, action }: RemoteSession) => {
    if (terminalId) select({ kind: 'terminal', id: terminalId });
    else open([key], action === 'takeOver');
  };
  const menuFor = (session: RemoteSession) => [
    ...(session.terminalId ? [{ label: 'Go To', icon: actions.goTo.icon, action: () => act(session) }] : [
      { label: 'Resume', icon: actions.resume.icon, disabled: busy || !session.canResume, action: () => open([session.key], false) },
      { label: 'Take Over', icon: actions.takeOver.icon, disabled: busy || !session.canTakeOver, action: () => open([session.key], true) },
    ]),
    { separator: true as const },
    { label: 'Kill Session', disabled: busy || !session.canStop, action: () => openKill(connection.id, session) },
  ];
  // Sessions are grouped and sorted by the labels supplied by the helper.
  const shown = state.sessions.filter(session => matches(session, narrowed)).sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
  const groups = new Set(shown.map(session => session.group));
  const resumable = shown.filter(session => !session.terminalId);
  const ordinary = shown.filter(session => session.canResume);
  const rows = shown.map((session): PickerRow => {
    const { standing, icon, label } = actions[session.action];
    return {
      key: session.key,
      group: groups.size > 1 ? session.group : undefined,
      className: 'remote-row',
      disabled: busy,
      row: {
        'data-standing': standing,
        'data-error': session.error ? '' : undefined,
        onContextMenu: event => { event.preventDefault(); openMenu(event.currentTarget, menuFor(session), { stale: connectionChanges(connection.id) }); },
      },
      item: { className: 'remote-item' },
      choose: () => act(session),
      content: <>
        <span className="tile" aria-hidden="true">
          <Icon name="terminal" />
          <span className="status-dot" data-standing={session.error ? 'error' : standing} />
        </span>
        <span className="hidden-text">{session.group}</span>
        <span className="item-titles">
          <span className="item-label">{session.label}</span>
          <span className="item-detail">{detailOf(session)}</span>
        </span>
        <span className="remote-action" data-tooltip={label}>
          <Icon name={icon} />
          <span className="hidden-text">{label}</span>
        </span>
      </>,
    };
  });
  return <Picker name="remote-sessions" className="remote-sessions" title={pageName.remote} searchLabel="Search Sessions"
    query={query} onQuery={setQuery} rows={rows} busy={busy}
    notices={state.errors.length ? state.errors.map(({ source, message }) =>
      <Notice key={(source ?? '') + message}>{message}</Notice>) : undefined}
    empty={<div className="empty-state" hidden={!!state.sessions.length || state.loading}><p>No Remote Sessions</p></div>}
    actions={<>
      <div className="split-button">
        <Button disabled={busy || !ordinary.length} onClick={() => open(ordinary.map(s => s.key), false)}>Resume All</Button>
        <button type="button" className="button split-more" aria-label="More Session Actions" aria-haspopup="menu" disabled={busy || !resumable.length}
          onClick={event => openMenu(event.currentTarget, [{ label: 'Take Over All', action: () => open(resumable.map(s => s.key), true) }], { stale: connectionChanges(connection.id) })}><Icon name="down" /></button>
      </div>
      <IconButton icon="reload" label="Refresh" disabled={state.refreshing}
        onClick={() => void refreshRemoteSessions(connection.id)} />
    </>} />;
}
