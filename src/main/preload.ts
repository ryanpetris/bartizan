import { contextBridge, ipcRenderer } from 'electron';
import type { Event } from '../shared';
import { createClient } from '../client';
contextBridge.exposeInMainWorld('bartizan', createClient({
  request: request => ipcRenderer.invoke('request', request),
  readVnc: (connectionId, id, attempt) => ipcRenderer.invoke('vnc-read', connectionId, id, attempt),
  writeVnc: (connectionId, id, attempt, data) => ipcRenderer.invoke('vnc-write', connectionId, id, attempt, data),
  onEvent: callback => {
    const listener = (_: unknown, event: Event) => callback(event);
    ipcRenderer.on('event', listener);
    return () => ipcRenderer.removeListener('event', listener);
  },
}, () => ipcRenderer.send('request-attention')));

// Electron can paint the empty page before the initial state and modal overlay arrive.
// Give the first frame with the main view a chance to paint before showing the window.
window.addEventListener('DOMContentLoaded', () => {
  new MutationObserver((_, observer) => {
    if (!document.querySelector('main')) return;
    observer.disconnect();
    requestAnimationFrame(() => requestAnimationFrame(() => ipcRenderer.send('interface-ready')));
  }).observe(document.getElementById('app')!, { childList: true });
});
