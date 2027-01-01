import { useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Event } from '../shared';
import { api, render, rows, select, selectTab, selectedWindowRow, rowKey, detached, popouts, type Popout, store, type Row } from './store';
import { prepare } from './overlay';

export let mainVisible = true;
const opening = new Set<string>();
const retiring: Popout[] = [];
export function windowAction(row = selectedWindowRow()) {
  if (!row || row.kind === 'connection' || !store.state.capabilities.embeddedBrowser) return;
  const child = detached(row);
  return child
    ? { label: 'Return to Main Window', icon: 'window' as const, action: () => dock(child, true) }
    : { label: 'Pop Out', icon: 'external' as const, action: () => void open(row) };
}

async function open(row: Row) {
  const id = rowKey(row);
  if (opening.has(id) || popouts.has(id)) return;
  const key = 'popout-' + crypto.randomUUID();
  const child = window.open('about:blank', '_blank', key);
  if (!child) return;
  opening.add(id);
  const styles = new AbortController();
  const target = await prepare(child.document, ['popout'], styles.signal);
  opening.delete(id);
  if (!rows().some(r => rowKey(r) === id)) {
    styles.abort();
    api.popout(key, 'return');
    return;
  }
  const content = target.createElement('main');
  content.className = 'main';
  target.body.append(content);
  child.addEventListener('focus', render);
  popouts.set(id, { key, row, content, styles, visible: true, fullscreen: false });
  api.popout(key, 'show', row.tab);
  render();
}

export function dock(child: Popout, activate: boolean) {
  const { row } = child;
  popouts.delete(rowKey(row));
  retiring.push(child);
  if (activate) {
    if (row.tab) selectTab(row.id, row.tab);
    else select({ kind: row.kind, id: row.id });
  }
  render();
}

export function pruneWindows() {
  for (const [id, child] of popouts) if (!rows().some(row => rowKey(row) === id)) dock(child, false);
}

export function windowEvent(event: Extract<Event, { type: 'window-visibility' | 'popout-return' | 'popout-fullscreen' }>) {
  const child = [...popouts.values()].find(item => item.key === event.key);
  if (event.type === 'window-visibility') {
    if (!event.key) mainVisible = event.visible;
    else if (child) child.visible = event.visible;
  } else if (child) {
    if (event.type === 'popout-return') dock(child, true);
    else child.fullscreen = event.fullscreen;
  }
  render();
}

/** Moving the container preserves local state, including file selection and search fields. */
export function Movable({ target, children }: { target?: HTMLElement; children: ReactNode }) {
  const [node] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    node.style.display = 'contents';
    (target ?? document.querySelector('main.main')!).append(node);
    return () => node.remove();
  }, [target, node]);
  return createPortal(children, node);
}

export function finishReturns() {
  for (const child of retiring.splice(0)) {
    child.styles.abort();
    api.popout(child.key, 'return');
  }
}
