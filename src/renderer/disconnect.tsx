import { useLayoutEffect, useRef } from 'react';
import { api, run, render, connectionOf, liveItems } from './store';
import { Button, Icon } from './ui';
import { openModal } from './dialogs';

let asked: string | undefined;
/**
 * Disconnects a connection, or cancels one still connecting. A connected connection with open terminals, VNC tabs or
 * browser sessions asks first.
 */
export function disconnect(connectionId: string) {
  if (connectionOf(connectionId)?.status !== 'connected' || !liveItems(connectionId)) {
    void run('session', api.disconnect(connectionId), connectionId);
    return;
  }
  if (asked) return;
  asked = connectionId;
  render();
}
/** Asks before a connection with open items disconnects. */
export function Disconnect() {
  return asked ? <DisconnectDialog connectionId={asked} /> : <dialog id="disconnect-dialog" className="prompt-dialog" />;
}
function DisconnectDialog({ connectionId }: { connectionId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const connection = connectionOf(connectionId);
  // Cancel takes the focus, so an Enter already on its way does not disconnect.
  useLayoutEffect(() => {
    openModal(dialog.current!, dialog.current!.querySelector('button')!);
  }, []);
  // A connection that goes or disconnects while the question stands leaves nothing to answer.
  useLayoutEffect(() => {
    if (connection?.status !== 'connected') dialog.current?.close();
  });
  return <dialog ref={dialog} id="disconnect-dialog" className="prompt-dialog" aria-labelledby="disconnect-title"
    onClose={() => { asked = undefined; render(); }}>
    <div className="dialog-form">
      <header className="dialog-header">
        <span className="dialog-icon warning"><Icon name="alert" /></span>
        <div className="dialog-titles">
          <h2 id="disconnect-title">Disconnect from {connection?.label}?</h2>
        </div>
      </header>
      <footer className="dialog-actions">
        <Button onClick={() => dialog.current!.close()}>Cancel</Button>
        <Button className="danger" onClick={() => {
          dialog.current!.close();
          void run('session', api.disconnect(connectionId), connectionId);
        }}>Disconnect</Button>
      </footer>
    </div>
  </dialog>;
}
