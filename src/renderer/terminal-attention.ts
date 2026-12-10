import { useLayoutEffect } from 'react';
import { api, render, store } from './store';

const pending = new Set<string>();
const selectedTerminal = () => store.selection?.kind === 'terminal' ? store.selection.id : undefined;

export const terminalBellLabel = 'Terminal bell';
export const terminalNeedsAttention = (id: string) => pending.has(id) && id !== selectedTerminal();
export const connectionNeedsAttention = (id: string) =>
  store.state.terminals.some(terminal => terminal.connectionId === id && terminalNeedsAttention(terminal.id));

export function notifyTerminalBell(terminalId: string) {
  if (!store.state.terminals.some(terminal => terminal.id === terminalId)) return;
  // The native window decides whether it has focus, independently of the renderer document.
  api.requestAttention();
  if (terminalId === selectedTerminal() || pending.has(terminalId)) return;
  pending.add(terminalId);
  render();
}

export function useTerminalAttention() {
  useLayoutEffect(() => {
    const selected = selectedTerminal();
    for (const id of pending)
      if (id === selected || !store.state.terminals.some(terminal => terminal.id === id)) pending.delete(id);
  });
}
