import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { openModal } from './dialogs';
import { render } from './store';
import { Button } from './ui';

export function FileDialog({ title, children, cancel, className = '' }: {
  title: string; children: ReactNode; cancel(): void; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    openModal(dialog, dialog.querySelector<HTMLElement>('[data-initial]') ?? undefined, cancel);
    return () => dialog.close();
  }, []);
  return <dialog className={'file-dialog ' + className} ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); cancel(); }}>
    <header className="dialog-header"><h2>{title}</h2></header>
    {children}
  </dialog>;
}

type Question = { title: string; detail?: ReactNode; field?: string; initial?: string; checkbox?: string; actions: string[] };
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
export function FileQuestions() {
  const pending = questions[0];
  return pending ? <QuestionForm key={pending.id} question={pending.question} finish={pending.resolve} /> : null;
}
function QuestionForm({ question, finish }: { question: Question; finish(answer?: Answer): void }) {
  const [value, change] = useState(question.initial ?? '');
  const [checked, check] = useState(false);
  const answer = (action: string) => finish({ action, value, checked });
  const [primary, ...others] = question.actions;
  const cancel = () => finish();
  return <FileDialog title={question.title} cancel={cancel}>
    <form onSubmit={event => { event.preventDefault(); answer(primary); }}>
      <section className="file-question">
        {question.detail}
        {question.field && <label className="stack-field">{question.field}
          <input className="input" data-initial required value={value} onFocus={event => event.target.select()} onChange={event => change(event.target.value)} />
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
