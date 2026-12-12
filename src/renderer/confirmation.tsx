import { useLayoutEffect, useRef } from 'react';
import { openModal } from './dialogs';
import { Button, Icon } from './ui';

type Props = {
  id: string;
  title: string;
  context?: string;
  action: string;
  withdrawn?: boolean;
  onOpen?(): void;
  onClose(): void;
  onConfirm(): void;
};

export function Confirmation({ id, title, context, action, withdrawn, onOpen, onClose, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    // Cancel takes focus so an Enter already on its way cannot confirm.
    openModal(dialog.current!, dialog.current!.querySelector('button')!);
    onOpen?.();
  }, []);
  useLayoutEffect(() => {
    if (withdrawn) dialog.current?.close();
  }, [withdrawn]);
  return <dialog ref={dialog} id={`${id}-dialog`} className="prompt-dialog" aria-labelledby={`${id}-title`} onClose={onClose}>
    <div className="dialog-form">
      <header className="dialog-header">
        <span className="dialog-icon warning"><Icon name="alert" /></span>
        <div className="dialog-titles">
          <h2 id={`${id}-title`}>{title}</h2>
          {context && <p className="dialog-context">{context}</p>}
        </div>
      </header>
      <footer className="dialog-actions">
        <Button onClick={() => dialog.current!.close()}>Cancel</Button>
        <Button className="danger" onClick={() => { dialog.current!.close(); onConfirm(); }}>{action}</Button>
      </footer>
    </div>
  </dialog>;
}
