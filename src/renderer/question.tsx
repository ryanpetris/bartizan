import { useRef, type MouseEvent } from 'react';
import type { Question } from '../shared';
import { api, popouts, render, type Popout } from './store';
import { Button, Icon } from './ui';
import { TabDialog } from './tab-dialog';
import { dismissPopups, popupOwner } from './popup';

type Asked = { id: string; question: Question };
/** Questions from the main process, asked in order within each window. */
const asked: Asked[] = [];
/** Give the question the keyboard without closing a menu in another window. */
export function ask(id: string, question: Question) {
  if (asked.some((entry) => entry.id === id)) return;
  asked.push({ id, question });
  if (popupOwner() === popouts.get('tab:' + question.tabId)) dismissPopups('escape');
  render();
}
/** Drops a question that no longer needs an answer, closing it if it is being asked. */
export function withdraw(id: string) {
  const index = asked.findIndex((entry) => entry.id === id);
  if (index >= 0) asked.splice(index, 1);
  render();
}
/** How long after a question appears a click on its buttons is taken as the end of one meant for the page. */
const settling = 500;
const wording = {
  leave: { title: 'Leave Page?', icon: 'alert', proceed: 'Leave', decline: 'Stay' },
  'hand-off': { title: 'Open in Another Application?', icon: 'external', proceed: 'Open', decline: 'Cancel' },
} as const;
/** Asks whether to leave a page that asks before it is left, or to open a link in another application. */
export function Questions() {
  const shown = new Set<Popout | undefined>();
  return asked.map(entry => {
    const owner = popouts.get('tab:' + entry.question.tabId);
    const active = !shown.has(owner);
    shown.add(owner);
    return <QuestionDialog key={entry.id} entry={entry} owner={owner} active={active} />;
  });
}
function QuestionDialog({ entry, owner, active }: { entry: Asked; owner?: Popout; active: boolean }) {
  const {
    id,
    question: { kind, detail },
  } = entry;
  const opened = useRef(0);
  const { title, icon, proceed, decline } = wording[kind];
  const onShow = (view: Window) => {
    opened.current = Date.now();
    view.requestAnimationFrame(() => { opened.current = Date.now(); });
  };
  const finish = (value: boolean) => {
    api.answerQuestion(id, value);
    withdraw(id);
  };
  const early = () => Date.now() - opened.current < settling;
  const answer = (value: boolean) => (event: MouseEvent) => {
    if (!event.detail || !early()) finish(value);
  };
  const hold = (event: MouseEvent) => {
    if (early()) event.preventDefault();
  };
  return (
    <TabDialog
      owner={owner} active={active} returnToPage={entry.question.page}
      initial={kind === 'leave' ? '.primary' : 'button'} onShow={onShow} cancel={() => finish(false)}
      id="question-dialog"
      className="prompt-dialog"
      aria-labelledby="question-title"
      aria-describedby="question-detail"
    >
      <div className="dialog-form">
        <header className="dialog-header">
          <span className={`dialog-icon${kind === 'leave' ? ' warning' : ''}`}>
            <Icon name={icon} />
          </span>
          <div className="dialog-titles">
            <h2 id="question-title">{title}</h2>
            <p id="question-detail" className="dialog-context question-detail">
              {detail}
            </p>
          </div>
        </header>
        <footer className="dialog-actions">
          <Button onMouseDown={hold} onClick={answer(false)}>
            {decline}
          </Button>
          <Button className="primary" onMouseDown={hold} onClick={answer(true)}>
            {proceed}
          </Button>
        </footer>
      </div>
    </TabDialog>
  );
}
