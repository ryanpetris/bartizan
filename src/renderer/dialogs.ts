import { type Popout, popouts, api, run, dialogHost, dialogOpen, focusView, render } from './store';
import { popupOpen } from './popup';

const managed = new WeakSet<HTMLDialogElement>();
const restore = new WeakMap<HTMLDialogElement, Element | null>();
const dismissals = new WeakMap<HTMLDialogElement, () => void>();
/** Modals stay on the stack until their close event, most recently opened last. */
const stacks = new WeakMap<Document, HTMLDialogElement[]>();
function stack(target: Document) {
  let dialogs = stacks.get(target);
  if (!dialogs) stacks.set(target, dialogs = []);
  return dialogs;
}
const ownerOf = (dialog: HTMLDialogElement) => [...popouts.values()].find(child => child.modal === dialog.ownerDocument);
/** Keep the overlay visible and the page inert until close fires. Chromium defers the event in a hidden view. */
export function holdPage(child?: Popout) {
  const target = child?.modal ?? dialogHost.document;
  const modals = stack(target);
  // Only the top dialog paints a backdrop, so stacked dialogs dim the window once.
  const top = topModal(target);
  for (const dialog of modals) dialog.toggleAttribute('data-covered', dialog !== top);
  const held = target !== document && modals.some(dialog => dialog.isConnected);
  const app = child?.content ?? document.getElementById('app');
  if (app) app.inert = held;
  return held;
}
/** The modal on top, which the popup layers of this page are drawn in so that they stay above it. */
export const topModal = (target = dialogHost.document) => [...stack(target)].reverse().find((dialog) => dialog.open && dialog.isConnected);
function forget(dialog: HTMLDialogElement) {
  const modals = stack(dialog.ownerDocument);
  const at = modals.indexOf(dialog);
  if (at >= 0) modals.splice(at, 1);
}
// A press outside a menu or other popup that takes input closes it and nothing more. The popup goes as the press begins,
// so whether one was open is noted before then, in each window that holds dialogs.
let pressClosesPopup = false;
const watched = new WeakSet<Window>();
/**
 * How long before a press the window may have come to the front for the press to count as the one that brought it there;
 * it also allows for the time the question takes to reach the main process.
 */
const activation = 100;
/** Whether a pointer event is on the dialog's backdrop, outside its box. */
function onBackdrop(dialog: HTMLDialogElement, { target, clientX: x, clientY: y }: MouseEvent) {
  const box = dialog.getBoundingClientRect();
  return target === dialog && (x < box.left || x > box.right || y < box.top || y > box.bottom);
}
/**
 * Opens a modal above the native page view and returns focus to where it was once no modal remains. A click that starts
 * and ends on the backdrop calls `dismiss`, or closes the dialog when none is given, unless it brings the window to the
 * front, closes a popup, or continues a run of clicks that did not start on the backdrop.
 */
export function openModal(dialog: HTMLDialogElement, focus?: HTMLElement, dismiss?: () => void, returnToPage = false) {
  const view = dialog.ownerDocument.defaultView!;
  if (!watched.has(view)) {
    watched.add(view);
    view.addEventListener('pointerdown', () => { pressClosesPopup = popupOpen(); }, true);
  }
  if (!managed.has(dialog)) {
    managed.add(dialog);
    let pressed: number | undefined, backdropRun = false;
    dialog.addEventListener('close', () => {
      backdropRun = false;
      closed(dialog);
    });
    dialog.addEventListener('mousedown', event => {
      pressed = undefined;
      const outside = onBackdrop(dialog, event);
      if (event.detail === 1) backdropRun = outside;
      if (!outside) return;
      event.preventDefault();
      if (backdropRun && !pressClosesPopup) pressed = event.timeStamp;
    });
    dialog.addEventListener('click', event => {
      if (pressed === undefined || !onBackdrop(dialog, event)) return;
      const elapsed = dialog.ownerDocument.defaultView!.performance.now() - pressed;
      void api.activatedWithin(elapsed + activation, ownerOf(dialog)?.key).then(activated => {
        if (!activated && dialog.open) dismissals.get(dialog)!();
      });
    });
  }
  dismissals.set(dialog, dismiss ?? (() => dialog.close()));
  if (!dialog.open) {
    const child = ownerOf(dialog);
    const root = child?.content.ownerDocument ?? document;
    // The address bar can remain the document's active element while the embedded page has the keyboard.
    if (!restore.has(dialog)) restore.set(dialog, returnToPage || (child?.row.tab && !root.hasFocus()) ? null : root.activeElement);
    forget(dialog);
    stack(dialog.ownerDocument).push(dialog);
    dialog.showModal();
    holdPage(child);
    render();
  }
  focus?.focus();
}
function closed(dialog: HTMLDialogElement) {
  if (!dialog.open) forget(dialog);
  const child = ownerOf(dialog);
  if (!child && dialog.ownerDocument !== dialogHost.document) return;
  holdPage(child);
  render();
  if (dialog.open) return;
  const previous = restore.get(dialog);
  // A file prompt detached while a save picker takes priority keeps its return target.
  if (dialog.isConnected) restore.delete(dialog);
  if (dialogOpen(child)) return;
  const root = child?.content.ownerDocument ?? document;
  if (previous?.isConnected && previous.ownerDocument === root && previous !== root.body &&
      !previous.closest('dialog, [hidden]') && 'focus' in previous && typeof previous.focus === 'function') {
    previous.focus();
    if (root.activeElement === previous) return;
  }
  if (!child) focusView();
  else if (child.row.tab) void run('browser', api.browser(child.row.id, 'focus', child.row.tab), child.row.connectionId);
}
