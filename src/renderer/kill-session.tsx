import { Confirmation } from './confirmation';
import type { RemoteSession } from '../shared';
import { api, run, render, connectionOf } from './store';

let asked: { connectionId: string; session: RemoteSession } | undefined;
export function openKill(connectionId: string, session: RemoteSession) {
  if (asked) return;
  asked = { connectionId, session };
  render();
}
/** Asks before a session on the host is ended, which no client can undo. */
export function KillSession() {
  if (!asked) return null;
  const { connectionId, session } = asked;
  const connection = connectionOf(connectionId);
  return <Confirmation id="kill" action="Kill" title={`Kill session “${session.label}”?`}
    context={`${session.group} on ${connection?.label ?? ''}`.trim()}
    withdrawn={!connection?.remoteSessions?.sessions.some(s => s.key === session.key)}
    onClose={() => { asked = undefined; render(); }}
    onConfirm={() => void run('session', api.killRemoteSession(connectionId, session.key), connectionId)} />;
}
