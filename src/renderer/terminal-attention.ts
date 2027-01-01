import { useLayoutEffect } from 'react';
import { mainSelection, popouts, api, render, store } from './store';

const pending = new Set<string>();
function viewing(id: string) {
  const selection = mainSelection();
  return selection?.kind === 'terminal' && selection.id === id || popouts.get('terminal:' + id)?.content.ownerDocument.hasFocus();
}

export const terminalBellLabel = 'Terminal bell';
export const terminalNeedsAttention = (id: string) => pending.has(id) && !viewing(id);
export const connectionNeedsAttention = (id: string) =>
  store.state.terminals.some(terminal => terminal.connectionId === id && terminalNeedsAttention(terminal.id));

export function notifyTerminalBell(terminalId: string) {
  if (!store.state.terminals.some(terminal => terminal.id === terminalId)) return;
  // The native window decides whether it has focus, independently of the renderer document.
  if (popouts.get('terminal:' + terminalId)?.content.ownerDocument.hasFocus()) return;
  api.requestAttention();
  if (viewing(terminalId) || pending.has(terminalId)) return;
  pending.add(terminalId);
  render();
}

export function useTerminalAttention() {
  useLayoutEffect(() => {
    for (const id of pending)
      if (viewing(id) || !store.state.terminals.some(terminal => terminal.id === id)) pending.delete(id);
  });
}
