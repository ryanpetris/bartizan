import { transferring } from './transfers';
import { Confirmation } from './confirmation';
import { api, run, render, connectionOf, liveItems } from './store';

let asked: string | undefined;
/**
 * Disconnects a connection, or cancels one still connecting. A connected connection with open terminals, files, VNC tabs, or
 * browser sessions asks first.
 */
export function disconnect(connectionId: string) {
  if (connectionOf(connectionId)?.status !== 'connected' || (!liveItems(connectionId) && !transferring(connectionId))) {
    void run('session', api.disconnect(connectionId), connectionId);
    return;
  }
  if (asked) return;
  asked = connectionId;
  render();
}
/** Asks before a connection with open items disconnects. */
export function Disconnect() {
  if (!asked) return null;
  const connectionId = asked;
  const connection = connectionOf(connectionId);
  return <Confirmation id="disconnect" action="Disconnect" title={`Disconnect from ${connection?.label}?`}
    withdrawn={connection?.status !== 'connected'}
    onClose={() => { asked = undefined; render(); }}
    onConfirm={() => void run('session', api.disconnect(connectionId), connectionId)} />;
}
