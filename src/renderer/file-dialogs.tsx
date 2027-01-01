import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { openModal } from './dialogs';
import { prepareModal } from './overlay';
import { dialogHost, popouts, render, type Popout } from './store';
import { Button } from './ui';

export function FileDialog({ title, children, cancel, className = '', owner, active = true }: {
  title: string; children: ReactNode; cancel(): void; className?: string; owner?: Popout; active?: boolean;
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
    openModal(dialog, resume.current ? undefined : dialog.querySelector<HTMLElement>('[data-initial]') ?? undefined, cancel);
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
  return createPortal(<dialog className={'file-dialog ' + className} ref={ref} aria-label={title}
    onFocus={event => { lastFocus.current = event.target; }} onCancel={event => { event.preventDefault(); cancel(); }}>
    <header className="dialog-header"><h2>{title}</h2></header>
    {children}
  </dialog>, node);
}

type Question = { origin?: string; pickerId?: string; title: string; detail?: ReactNode; field?: string; initial?: string; checkbox?: string; actions: string[] };
type Answer = { action: string; value: string; checked: boolean };
let nextQuestion = 0;
const questions: { id: number; question: Question; resolve(answer?: Answer): void }[] = [];
export function askFile(question: Question, signal?: AbortSignal) {
  return new Promise<Answer | undefined>(resolve => {
    const pending = { id: nextQuestion++, question, resolve: (answer?: Answer) => {
      signal?.removeEventListener('abort', cancel);
      questions.splice(questions.indexOf(pending), 1);
      resolve(answer);
      render();
    } };
    const cancel = () => pending.resolve();
    questions.push(pending);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel);
    render();
  });
}
export function FileQuestions({ pickers }: { pickers: Map<Popout | undefined, string | undefined> }) {
  const shown = new Set<Popout | undefined>();
  return questions.map(({ id, question, resolve }) => {
    const owner = question.origin ? popouts.get(question.origin) : undefined;
    // A returned save picker keeps its own confirmation above it while unrelated questions wait.
    const active = question.pickerId === pickers.get(owner) && !shown.has(owner);
    if (active) shown.add(owner);
    return <QuestionForm key={id} question={question} finish={resolve} owner={owner} active={active} />;
  });
}
function QuestionForm({ question, finish, owner, active }: {
  question: Question; finish(answer?: Answer): void; owner?: Popout; active: boolean;
}) {
  const [value, change] = useState(question.initial ?? '');
  const [checked, check] = useState(false);
  const answer = (action: string) => finish({ action, value, checked });
  const [primary, ...others] = question.actions;
  const cancel = () => finish();
  return <FileDialog owner={owner} active={active} title={question.title} cancel={cancel}>
    <form onSubmit={event => { event.preventDefault(); answer(primary); }}>
      <section className="file-question">
        {question.detail}
        {question.field && <label className="stack-field">{question.field}
          <input className="input" data-initial="select" required value={value} onChange={event => change(event.target.value)} />
        </label>}
        {question.checkbox && <label className="file-check">
          <input type="checkbox" checked={checked} onChange={event => check(event.target.checked)}
            onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
          {question.checkbox}
        </label>}
      </section>
      <footer className="dialog-actions">
        <Button data-initial={question.checkbox ? true : undefined} onClick={cancel}>Cancel</Button>
        {others.map(action => <Button key={action} onClick={() => answer(action)}>{action}</Button>)}
        <Button type="submit" className={primary === 'Delete' ? 'danger' : 'primary'}>{primary}</Button>
      </footer>
    </form>
  </FileDialog>;
}
