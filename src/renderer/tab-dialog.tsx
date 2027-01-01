import { useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { openModal } from './dialogs';
import { prepareModal } from './overlay';
import { dialogHost, type Popout } from './store';

export function TabDialog({ children, cancel, dismiss = cancel, owner, active = true, returnToPage, onShow, initial = '[data-initial]', ...props }:
  HTMLAttributes<HTMLDialogElement> & {
    children: ReactNode; cancel(): void; dismiss?(): void; owner?: Popout; active?: boolean;
    returnToPage?: boolean; onShow?(view: Window): void; initial?: string;
  }) {
  // Keep one portal target so a return to the main window preserves the form and its folder listing.
  const [node, setNode] = useState<HTMLDivElement>();
  const ref = useRef<HTMLDialogElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const resume = useRef<(() => void) | undefined>(undefined);
  const target = owner ? owner.modal : dialogHost.document;
  useLayoutEffect(() => {
    if (!active) return;
    if (!target) {
      void prepareModal(owner!);
      return;
    }
    if (!node) {
      setNode(document.createElement('div'));
      return;
    }
    const dialog = ref.current!;
    target.body.append(node);
    onShow?.(target.defaultView!);
    openModal(dialog, resume.current ? undefined : dialog.querySelector<HTMLElement>(initial) ?? undefined, dismiss, returnToPage);
    if (resume.current) resume.current();
    else dialog.querySelector<HTMLInputElement>('input[data-initial="select"]')?.select();
    return () => {
      // A stacked confirmation owns the document's focus when both dialogs move together.
      const focused = dialog.contains(target.activeElement) ? target.activeElement as HTMLElement : lastFocus.current;
      if (focused && dialog.contains(focused)) {
        const input = focused.matches('input') ? focused as HTMLInputElement : undefined;
        const start = input?.selectionStart, end = input?.selectionEnd, direction = input?.selectionDirection;
        resume.current = () => {
          focused.focus();
          if (input && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined);
        };
      }
      dialog.close();
      node.remove();
    };
  }, [target, owner, active, node]);
  if (!node) return null;
  return createPortal(<dialog {...props} data-tab-dialog ref={ref} onFocus={event => { lastFocus.current = event.target; }}
    onCancel={event => { event.preventDefault(); cancel(); }}>{children}</dialog>, node);
}
