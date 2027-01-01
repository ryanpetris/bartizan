import { popouts, type Popout } from './store';
import { useContext, createContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Bounds, OverlayName } from '../shared';
import { api, store, render, dialogOpen, dialogHost } from './store';
import { holdPage } from './dialogs';

/** Where each overlay's document is in this window while it shows. */
export const documentOrigins = new WeakMap<Document, { x: number; y: number }>();
/** Each overlay's document once its styles have loaded, or nothing when the overlay could not open. */
export const OverlayOwner = createContext<Popout | undefined>(undefined);
const documents = new Map<string, Promise<Document | undefined>>();
const watchers = new Set<(target: Document) => void>();
/** Calls `watch` with each child document as it becomes ready, and with already open overlays. */
export function watchChildDocuments(watch: (target: Document) => void) {
  watchers.add(watch);
  for (const ready of documents.values()) void ready.then((target) => target && watch(target));
}
/**
 * An overlay is a blank child window that the main process shows as a transparent view above the pages. It shares this
 * window's process, so this window styles it and renders into it.
 */
function open(name: OverlayName, owner?: Popout) {
  const key = owner ? `${owner.key}-overlay-${name}` : `overlay-${name}`;
  let ready = documents.get(key);
  if (!ready) {
    // A reloaded page opens a fresh overlay even if the previous one is still closing.
    const child = window.open('about:blank', '_blank', key);
    ready = child
      ? prepare(child.document, ['overlay', `overlay-${name}`], owner?.styles.signal)
      : Promise.resolve(undefined);
    documents.set(key, ready);
    owner?.styles.signal.addEventListener('abort', () => documents.delete(key));
  }
  return ready;
}
export async function prepare(target: Document, classes: string[], popped?: AbortSignal) {
  const root = target.documentElement;
  // The application sets its fonts and appearance on its root element.
  const mirror = () => {
    for (const { name } of [...root.attributes]) root.removeAttribute(name);
    for (const { name, value } of document.documentElement.attributes) root.setAttribute(name, value);
    root.classList.add(...classes);
    if (popped) delete root.dataset.fullscreen;
  };
  mirror();
  const attributes = new MutationObserver(mirror);
  attributes.observe(document.documentElement, { attributes: true });
  const styles = new MutationObserver(() => void copy());
  popped?.addEventListener('abort', () => { attributes.disconnect(); styles.disconnect(); });
  // The overlay keeps its own copy of each of this window's stylesheets, in the same order.
  const copies = new Map<Element, Element>(),
    loads = new WeakMap<Element, Promise<unknown>>();
  const copy = () => {
    const sources = [...document.querySelectorAll('link[rel="stylesheet"], style')];
    let next: Element | null = null;
    for (const source of sources.reverse()) {
      let copied = copies.get(source);
      if (!copied) {
        const node = (copied = target.importNode(source, true));
        copies.set(source, node);
        if (node.nodeName === 'LINK')
          loads.set(node, new Promise((resolve) => { node.addEventListener('load', resolve); node.addEventListener('error', resolve); }));
        target.head.insertBefore(node, next);
      } else if (copied.textContent !== source.textContent) copied.textContent = source.textContent;
      next = copied;
    }
    // A replaced stylesheet stays until the overlay's copies have loaded, so the overlay is never left unstyled. That
    // includes its own copy, because a link removed while it loads never fires load or error.
    const loaded = Promise.all([...copies.values()].map((node) => loads.get(node)));
    const removed = [...copies].filter(([source]) => !source.isConnected);
    for (const [source] of removed) copies.delete(source);
    return loaded.then(() => { for (const [, node] of removed) node.remove(); });
  };
  await copy();
  for (const watch of watchers) watch(target);
  // Vite updates styles in this window as their sources change.
  if (process.env.NODE_ENV === 'development' && !popped?.aborted)
    styles.observe(document.head, { childList: true, subtree: true, characterData: true });
  return target;
}

/**
 * Draws its children above the pages. `place` turns the children's size into a place in this window; its top left
 * corner should stay put while the size changes, because a view that moves as it resizes shows a frame out of place.
 * Without a place, and while a dialog is open unless `overDialogs`, the overlay is hidden. `onLeave` is called when
 * focus is neither in this window nor in the overlay.
 */
export function Overlay({
  name,
  place,
  onLeave,
  overDialogs = false,
  host,
  children,
}: {
  name: OverlayName;
  place: (size: { width: number; height: number }) => Bounds | undefined;
  onLeave?: () => void;
  overDialogs?: boolean;
  host?: Popout;
  children: ReactNode;
}) {
  const owner = useContext(OverlayOwner);
  const parent = host ?? owner;
  const root = parent?.content.ownerDocument ?? document;
  const [target, setTarget] = useState<Document>();
  const surface = useRef<HTMLDivElement>(null),
    shown = useRef('null');
  const sync = () => {
    const node = surface.current;
    const bounds = node && node.offsetWidth && node.offsetHeight && (overDialogs || !dialogOpen(parent)) ? place({ width: node.offsetWidth, height: node.offsetHeight }) : undefined;
    const rounded = bounds
      ? { x: Math.max(0, Math.round(bounds.x)), y: Math.max(0, Math.round(bounds.y)), width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) }
      : null;
    if (rounded && target) documentOrigins.set(target, rounded);
    const key = rounded ? JSON.stringify([parent?.key, rounded]) : 'null';
    if (key === shown.current) return;
    shown.current = key;
    api.overlay(name, rounded, parent?.key);
  };
  const latest = useRef(sync),
    leave = useRef(onLeave);
  latest.current = sync;
  leave.current = onLeave;
  // The overlay opens once there is something to draw in it.
  const wanted = Boolean(children) || Boolean(target);
  useLayoutEffect(() => {
    if (!wanted) return;
    void open(name, owner).then(setTarget);
  }, [name, wanted]);
  useLayoutEffect(
    () => () => {
      if (shown.current !== 'null') api.overlay(name, null, owner?.key);
    },
    [name],
  );
  useLayoutEffect(() => latest.current());
  useLayoutEffect(() => {
    const view = target?.defaultView;
    if (!view || !surface.current) return;
    const resync = () => latest.current();
    const observer = new view.ResizeObserver(resync);
    observer.observe(surface.current);
    // Focus moves between this window and the overlay with a blur in one and, a little later, the focus in the other.
    const left = () => setTimeout(() => { if (!root.hasFocus() && !target.hasFocus()) leave.current?.(); }, 150);
    root.defaultView!.addEventListener('resize', resync);
    root.defaultView!.addEventListener('blur', left);
    view.addEventListener('blur', left);
    return () => {
      observer.disconnect();
      root.defaultView?.removeEventListener('resize', resync);
      root.defaultView?.removeEventListener('blur', left);
      view.removeEventListener('blur', left);
    };
  }, [target, root]);
  return target ? createPortal(<div ref={surface} className="overlay-surface">{children}</div>, target.body) : null;
}

export async function prepareModal(child: Popout) {
  child.modal = await open('modal', child);
  render();
}

/** The modal overlay's document: undefined while it opens, and null where there is none, as in a browser. */
let modalDocument: Document | null | undefined;
/**
 * Opens the modal overlay, where dialogs draw over the pages, and holds its children until it has opened. The overlay
 * stays visible through the last dialog's close event. It covers the window below the band where the title bar is, which the
 * application page keeps; `--chrome-top` marks that band.
 */
export function ModalLayer({ children }: { children: ReactNode }) {
  const overlaid = store.state.capabilities.embeddedBrowser;
  useLayoutEffect(() => {
    if (!overlaid) {
      modalDocument = null;
      render();
      return;
    }
    void open('modal').then((ready) => {
      if (ready) dialogHost.document = ready;
      modalDocument = ready ?? null;
      render();
    });
  }, [overlaid]);
  return <>
    {modalDocument !== undefined && children}
    {overlaid && <ModalBounds />}
    {[...popouts.values()].map(child => child.modal && <ModalBounds key={child.key} child={child} />)}
  </>;
}

function ModalBounds({ child }: { child?: Popout }) {
  const probe = useRef<HTMLDivElement>(null), shown = useRef('null');
  const applicationDialog = useRef(false);
  const view = child?.content.ownerDocument.defaultView ?? window;
  const sync = () => {
    const held = holdPage(child);
    const top = Math.round(probe.current!.getBoundingClientRect().height);
    const bounds = held ? { x: 0, y: top, width: view.innerWidth, height: view.innerHeight - top } : null;
    const target = child?.modal ?? modalDocument;
    if (target) documentOrigins.set(target, { x: 0, y: top });
    const key = JSON.stringify(bounds);
    const asking = !child && !!target?.querySelector('dialog[open]:not([data-tab-dialog])');
    const activate = asking && !applicationDialog.current;
    applicationDialog.current = asking;
    if (!activate && key === shown.current) return;
    shown.current = key;
    api.overlay('modal', bounds, child?.key, activate);
  };
  const latest = useRef(sync);
  latest.current = sync;
  useLayoutEffect(() => latest.current());
  useLayoutEffect(() => {
    const resync = () => latest.current();
    // The title bar's band changes height with the window controls, which settle after the theme that sets them.
    const observer = new view.ResizeObserver(resync);
    observer.observe(probe.current!);
    view.addEventListener('resize', resync);
    return () => {
      observer.disconnect();
      view.removeEventListener('resize', resync);
    };
  }, [view]);
  const mask = <div ref={probe} className="modal-probe" hidden={child?.fullscreen} aria-hidden="true" />;
  return child ? createPortal(mask, view.document.body) : mask;
}
/** Draws a dialog in the modal overlay, or in this page where there is none. */
export function Modal({ children }: { children: ReactNode }) {
  return modalDocument ? createPortal(children, modalDocument.body) : <>{children}</>;
}
