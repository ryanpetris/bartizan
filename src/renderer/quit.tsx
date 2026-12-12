import { Confirmation } from './confirmation';
import { api, render, store } from './store';

let requested = false;
export function openQuit() {
  if (requested) return api.askingToQuit();
  requested = true;
  render();
}

export function Quit() {
  if (!requested) return null;
  const live = store.state.connections.filter(connection => connection.status !== 'closed').length;
  return <Confirmation id="quit" action="Quit" title="Quit Bartizan?"
    context={`${live} active ${live === 1 ? 'connection' : 'connections'}`}
    onOpen={api.askingToQuit}
    onClose={() => { requested = false; render(); }}
    onConfirm={api.quit} />;
}
