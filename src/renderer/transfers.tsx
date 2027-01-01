import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { formatBytes, type Connection, type FileTransfer, type TransferEvent, type TransferSummary } from '../shared';
import { childPath, parentPath, type FileEntry } from '../file-operations';
import { copy, type Conflict, type FileSystem } from '../file-system';
import { askFile } from './file-dialogs';
import { api, connectionOf, useViewFocus, openFiles, render, run, store } from './store';
import { Button, Icon, IconButton } from './ui';
import { Select } from './select';

export type Side = { fs: FileSystem; path: string; entries: FileEntry[]; viaLink?: boolean };

type WebTransfer = Omit<FileTransfer, 'id' | 'conflict' | 'rate' | 'canRetry'> & {
  id: number; started: number; viaLink?: boolean; connectionId: string; source: FileSystem; destination: FileSystem; controller: AbortController;
};
type Transfer = WebTransfer | (FileTransfer & { connectionId: string });

let nextTransfer = 0;
const transfers = new Map<number | string, Transfer>();
const questions = new Map<string, AbortController>();
const summaries = new Map<string, TransferSummary>();
type Queue = { tail: Promise<void>; completedBytes: number };
const pending = new Map<string, Queue>();
const listeners = new Set<Refresh>();
type Refresh = (fs: Pick<FileSystem, 'connectionId'>, path?: string, subtree?: string) => void;
export function onRefresh(listener: Refresh) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function refresh(fs: Pick<FileSystem, 'connectionId'>, path?: string, subtree?: string) {
  for (const listener of listeners) listener(fs, path, subtree);
}
const active = (item: Transfer) => item.finished == null;
const acknowledged = new Map<string, number>();

export function transferring(id: string) {
  for (const item of transfers.values()) if (item.connectionId === id && active(item)) return true;
  return false;
}

export function pendingDownloads() {
  return [...transfers.values()].filter((item): item is FileTransfer & { connectionId: string } =>
    !('controller' in item) && item.status === 'Choosing');
}

export function endTransfers(id: string, removed: boolean) {
  pending.delete(id);
  summaries.delete(id);
  if (removed) acknowledged.delete(id);
  for (const item of transfers.values()) {
    if (item.connectionId !== id) continue;
    item.expired = true;
    if (!('controller' in item)) item.canRetry = false;
    if (active(item)) {
      if ('controller' in item) item.controller.abort();
      else questions.get(item.id)?.abort();
      item.status = 'Cancelled';
      item.finished = Date.now();
    }
    if (removed) transfers.delete(item.id);
  }
}

const progressListeners = new Set<() => void>();
function subscribeProgress(listener: () => void) {
  progressListeners.add(listener);
  return () => { progressListeners.delete(listener); };
}
function updateProgress() {
  for (const listener of progressListeners) listener();
}

async function askConflict(name: string, replace: boolean, signal: AbortSignal, origin?: string) {
  const answer = await askFile({ origin, title: 'File already exists', detail: name,
    checkbox: 'Apply to remaining conflicts', actions: [...(replace ? ['Replace'] : []), 'Keep Both', 'Skip'] }, signal);
  if (!answer) return;
  const choice: Conflict = answer.action === 'Replace' ? 'replace' : answer.action === 'Keep Both' ? 'keep' : 'skip';
  return { choice, apply: answer.checked };
}

async function prompt(connection: string, { id, tabId }: FileTransfer, { name, replace }: NonNullable<FileTransfer['conflict']>) {
  const controller = new AbortController();
  questions.set(id, controller);
  const origin = tabId ? 'files:' + tabId : 'transfers:' + connection;
  const answer = await askConflict(name, replace, controller.signal, origin);
  questions.delete(id);
  if (!controller.signal.aborted) {
    await run('files', answer ? api.answerTransfer(connection, id, answer) : api.cancelTransfer(connection, id), connection);
  }
}

function clearHistory(connection: string) {
  for (const item of transfers.values()) {
    if (item.connectionId === connection && !active(item)) transfers.delete(item.id);
  }
}

export function receiveTransfer(event: TransferEvent) {
  const { connectionId } = event;
  if (event.type !== 'transfer-clear') summaries.set(connectionId, event.summary);
  if (event.type === 'transfer-progress') {
    const item = transfers.get(event.id);
    if (item && !('controller' in item)) {
      item.bytes = event.bytes;
      item.rate = event.rate;
      updateProgress();
    }
    return;
  }
  if (event.type === 'transfer-clear') clearHistory(connectionId);
  else {
    for (const item of event.items) {
      transfers.set(item.id, { ...item, connectionId });
      if (!item.conflict || item.expired) questions.get(item.id)?.abort();
      else if (!questions.has(item.id)) void prompt(connectionId, item, item.conflict);
    }
    if (event.refresh) refresh(event.refresh, event.refresh.directory, event.refresh.subtree);
  }
  render();
}

type Batch = { choice?: Conflict };

async function transfer(item: WebTransfer, batch: Batch, queue: Queue) {
  const { source, destination, controller, path, to } = item;
  if (controller.signal.aborted) return;
  item.status = item.upload ? 'Uploading' : 'Downloading';
  item.started = performance.now();
  render();
  let skipped = 0;
  let committed = 0;
  try {
    const result = await copy({
      skipped() { skipped++; },
      committed(bytes) { committed += bytes; },
      resolved(from, entry, target) {
        if (from !== path) return;
        item.entry = entry;
        item.to = target;
        render();
      },
      source, destination, signal: controller.signal,
      async conflict(name, replace) {
        if (batch.choice && (batch.choice !== 'replace' || replace)) return batch.choice;
        const start = performance.now();
        const answer = await askConflict(name, replace, controller.signal);
        const waiting = performance.now() - start;
        item.started += waiting;
        if (!answer) { controller.abort(); return 'skip'; }
        if (answer.apply) batch.choice = answer.choice;
        return answer.choice;
      },
      progress(bytes) { item.bytes += bytes; updateProgress(); },
    }, path, to);
    item.status = result ? 'Completed' : 'Skipped';
    if (skipped) item.error = skipped + ' skipped';
  } catch (error) {
    item.status = controller.signal.aborted ? 'Cancelled' : 'Failed';
    if (!controller.signal.aborted) item.error = (error as Error).message;
  } finally {
    item.finished = Date.now();
    queue.completedBytes += committed;
    // Opening a folder link gives the pane a canonical path that differs from the drop path.
    refresh(destination, item.viaLink ? undefined : parentPath(item.to), item.entry.kind === 'directory' ? item.to : undefined);
    render();
  }
}

function enqueue(item: WebTransfer, batch: Batch = {}) {
  Object.assign(item, { status: 'Queued', bytes: 0, finished: undefined, error: undefined, controller: new AbortController() });
  transfers.set(item.id, item);
  const { controller, connectionId } = item;
  const queue = pending.get(connectionId) ?? { tail: Promise.resolve(), completedBytes: 0 };
  const next = queue.tail.then(() => controller.signal.aborted ? undefined : transfer(item, batch, queue));
  queue.tail = next;
  pending.set(connectionId, queue);
  void next.finally(() => { if (pending.get(connectionId)?.tail === next) pending.delete(connectionId); });
  render();
}
export function queue(connectionId: string, tabId: string, source: Side, target: Side) {
  const upload = !source.fs.connectionId;
  if (store.state.capabilities.localFiles) {
    const session = connectionOf(connectionId)?.fileSession;
    if (session) void run('files', api.queueTransfers(connectionId, {
      session, tabId, source: source.path, target: target.path, entries: source.entries, upload, viaLink: target.viaLink,
    }), connectionId);
    return;
  }
  const batch: Batch = {};
  for (const entry of source.entries) {
    const path = childPath(source.path, entry.name);
    enqueue({ id: nextTransfer++, connectionId, upload, source: source.fs, destination: target.fs, viaLink: target.viaLink,
      path, to: childPath(target.path, entry.name), entry,
      status: 'Queued', bytes: 0, started: 0, controller: new AbortController() }, batch);
  }
}

const sections = ['In progress', 'Queued', 'Failed', 'Completed', 'Cancelled'] as const;
type Section = typeof sections[number];
const filters = ['All statuses', ...sections].map(label => ({ value: label, label }));

function Label({ text }: { text: string }) {
  return <span data-tooltip={text}>{text}</span>;
}

const status = (item: Transfer) => item.status === 'Choosing' ? 'Choosing destination' : item.status;

const size = (item: Transfer) => item.entry.kind === 'file' ? item.entry.size : undefined;

function groupsFor(connection: Connection) {
  const groups: Record<Section, Transfer[]> = { 'In progress': [], Queued: [], Failed: [], Completed: [], Cancelled: [] };
  for (const item of transfers.values()) {
    if (item.connectionId !== connection.id) continue;
    const state = item.status;
    if (state === 'Queued' || state === 'Failed' || state === 'Cancelled') groups[state].push(item);
    else groups[active(item) ? 'In progress' : 'Completed'].push(item);
  }
  return groups;
}

function unseen(id: string, failures: Transfer[]) {
  return failures.some(item => item.finished! > (acknowledged.get(id) ?? 0));
}

function percentage(bytes: number, total?: number | null) {
  return total == null ? undefined : Math.min(100, Math.floor(bytes / (total || 1) * 100));
}

const idle = () => () => {};
type ProgressProps = { id: string; groups: Record<Section, Transfer[]> };
function useProgress({ id, groups }: ProgressProps) {
  const items = groups['In progress'].concat(groups.Queued);
  const progress = useSyncExternalStore(subscribeProgress, () =>
    summaries.get(id) ?? items.reduce((sum, item) => sum + item.bytes, 0));
  const summary = typeof progress === 'number' ? webSummary(id, items, progress) : progress;
  return { ...summary, percent: percentage(summary.bytes, summary.total) };
}

function webSummary(id: string, items: Transfer[], transferred: number): TransferSummary {
  const committed = pending.get(id)?.completedBytes ?? 0;
  let total: number | null = committed;
  let up = 0, down = 0;
  for (const item of items) {
    const length = size(item);
    total = length == null || total == null ? null : total + length;
    if (item.upload) up += speed(item);
    else down += speed(item);
  }
  return { bytes: committed + transferred, total, up, down };
}

function speed(item: Transfer) {
  if (!active(item) || !item.bytes) return 0;
  if (!('controller' in item)) return item.rate;
  const elapsed = performance.now() - item.started;
  return elapsed > 0 ? item.bytes * 1000 / elapsed : 0;
}

function canRetry(item: Transfer) {
  if (!('controller' in item)) return item.canRetry;
  return !item.expired && (item.status === 'Failed' || item.status === 'Cancelled');
}

export function transferIndicator(connection: Connection) {
  const groups = groupsFor(connection);
  const count = groups['In progress'].length + groups.Queued.length;
  return {
    count, error: unseen(connection.id, groups.Failed),
    ring: count > 0 && <ProgressRing id={connection.id} groups={groups} />,
  };
}

function ProgressRing(props: ProgressProps) {
  const { percent } = useProgress(props);
  return <svg className="transfer-ring" viewBox="0 0 24 24" role="progressbar" aria-label="Overall progress"
    aria-valuenow={percent} data-indeterminate={percent == null || undefined}>
    <circle cx="12" cy="12" r="10" />
    <circle cx="12" cy="12" r="10" pathLength="100" strokeDasharray={`${percent ?? 30} 100`} />
  </svg>;
}

function cancel(id: string, item: Transfer) {
  if (!('controller' in item)) return void run('files', api.cancelTransfer(id, item.id), id);
  item.controller.abort();
  if (item.status === 'Queued') {
    item.status = 'Cancelled';
    item.finished = Date.now();
    render();
  }
}

function retry(item: Transfer) {
  if ('controller' in item) enqueue(item);
  else void run('files', api.retryTransfer(item.connectionId, item.id), item.connectionId);
}

function clearFinished(connection: Connection) {
  if (store.state.capabilities.localFiles) void run('files', api.clearTransfers(connection.id), connection.id);
  else clearHistory(connection.id);
  render();
}

function matches(item: Transfer, query: string) {
  if (!query) return true;
  const fields = [item.workspaceId ? item.entry.name : 'Files', item.path, item.to];
  return [...fields, status(item), item.error].some(field => field?.toLowerCase().includes(query));
}

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });

function TransferRow({ connection, item }: { connection: Connection; item: Transfer }) {
  const file = !item.workspaceId;
  const name = item.entry.name;
  const folder = item.to && parentPath(item.to);
  const state = status(item);
  const running = active(item) && state !== 'Queued';
  const upload = file ? item.upload : item.status === 'Uploading';
  const direction = upload ? 'Upload' : 'Download';
  const total = size(item);
  const bytes = useSyncExternalStore(running ? subscribeProgress : idle, () => item.bytes);
  const partial = running || state === 'Cancelled' || state === 'Failed';
  const rate = speed(item);
  const showPhase = running && (!rate || state === 'Saving' || !file && item.upload);
  const show = state === 'Completed' &&
    (item.upload ? connection.status === 'connected' : store.state.capabilities.localFiles);

  // Files keeps the local side on the left, including when Keep Both changes the destination name.
  const [local, remote] = !file ? [name, name] : upload ? [item.path, item.to] : [item.to, item.path];
  const left = local.slice(local.lastIndexOf('/') + 1);
  const right = remote.slice(remote.lastIndexOf('/') + 1);
  const root = 'controller' in item ? (upload ? item.source : item.destination).label : '';
  const arrow = <Icon name={file && !upload ? 'back' : 'forward'} />;
  return <li className="transfer-row" data-state={state}>
    <span className="tile" role="img" aria-label={direction} data-tooltip={direction}>
      <Icon name={state === 'Queued' ? 'clock' : upload ? 'upload' : 'download'} />
      {!active(item) && <span className="status-dot" />}
    </span>
    <div className="transfer-body">
      <div className="transfer-name item-label">
        <Label text={left} />{left !== right && <>{arrow}<Label text={right} /></>}
      </div>
      {running && <>
        {total !== undefined && <strong>{percentage(bytes, total)}%</strong>}
        <progress aria-label={name} max={total || 1} value={total == null ? undefined : bytes} />
      </>}
      <div className="transfer-path item-detail">
        {file ? <><Label text={root + parentPath(local)} />{arrow}<Label text={parentPath(remote)} /></> :
          <><span className="transfer-source" data-tooltip={item.path}>{item.path}</span>
            {folder && <>{arrow}<Label text={item.upload ? connection.label + ' ' + folder : folder} /></>}</>}
      </div>
      <div className="transfer-meta">
        <span className="transfer-size">
          {partial && total != null && formatBytes(bytes) + ' / '}{formatBytes(total ?? bytes)}
        </span>
        <div className="transfer-detail">
          {showPhase && <span>{state}</span>}
          {rate > 0 && <span>{formatBytes(rate)}/s</span>}
          {state === 'Skipped' && <span>Skipped</span>}
          {item.error && <span className="transfer-error">{item.error}</span>}
          {item.finished && <time data-tooltip={timestamp.format(item.finished)}>{time.format(item.finished)}</time>}
        </div>
      </div>
    </div>
    {active(item) ? <IconButton icon="close" label={'Cancel ' + name} onClick={() => cancel(connection.id, item)} /> :
      canRetry(item) ?
        <IconButton icon="reload" label={'Retry ' + name} onClick={() => retry(item)} /> :
      show ? <IconButton icon="folder" label={'Show ' + name + ' in Folder'} onClick={() =>
        void openFiles(connection.id, item.upload ? folder : undefined, item.upload ? undefined : folder)} /> : <span />}
  </li>;
}

function Summary(props: ProgressProps) {
  const { bytes, total, percent, down, up } = useProgress(props);
  return <div className="transfer-summary">
    {down > 0 && <span><Icon name="download" /><span className="visually-hidden">Download </span>{formatBytes(down)}/s</span>}
    {up > 0 && <span><Icon name="upload" /><span className="visually-hidden">Upload </span>{formatBytes(up)}/s</span>}
    <progress aria-label="Overall progress" max={total || 1} value={total == null ? undefined : bytes} />
    <span>{percent != null ? percent + '%' : formatBytes(bytes) + ' transferred'}</span>
  </div>;
}

export function Transfers({ connectionId }: { connectionId: string }) {
  const connection = connectionOf(connectionId)!;
  const groups = groupsFor(connection);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('All statuses');
  const [collapsed, setCollapsed] = useState<Section[]>([]);
  const search = useRef<HTMLInputElement>(null);
  useViewFocus(search);

  const term = query.trim().toLowerCase();
  const shown = sections.filter(section => filter === 'All statuses' || section === filter).map(section => {
    const items = groups[section].filter(item => matches(item, term));
    if (section !== 'In progress' && section !== 'Queued') items.sort((a, b) => b.finished! - a.finished!);
    return { section, items, expanded: !collapsed.includes(section) };
  }).filter(group => group.items.length);
  const failures = useRef<HTMLUListElement>(null);
  const failed = shown.find(group => group.section === 'Failed' && group.expanded);
  const latest = failed?.items.length === groups.Failed.length ? failed.items[0].finished : undefined;
  useLayoutEffect(() => {
    const row = failures.current?.firstElementChild;
    if (!row || !latest || latest <= (acknowledged.get(connectionId) ?? 0)) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      acknowledged.set(connectionId, latest);
      render();
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [connectionId, latest]);

  const finished = groups.Completed.length + groups.Failed.length + groups.Cancelled.length;
  const empty = !finished && !groups['In progress'].length && !groups.Queued.length;
  return <section className="view page transfers" aria-label="Transfers">
    <header className="page-toolbar">
      <label className="picker-search">
        <Icon name="search" />
        <input ref={search} className="input" type="search" placeholder="Search transfers" aria-label="Search transfers"
          spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <Select aria-label="Filter transfers" options={filters} value={filter} onChange={setFilter} />
      <Button disabled={!finished} onClick={() => clearFinished(connection)}>Clear Finished</Button>
    </header>
    <div className="transfer-list">
      {!shown.length && <div className="empty-state"><Icon name="transfers" />{empty ? 'No transfers yet' : 'No matching transfers'}</div>}
      {shown.map(({ section, items, expanded }) => <section key={section} aria-label={section}>
        <header>
          <h3 className="picker-group">
            <button aria-expanded={expanded} onClick={() => setCollapsed(expanded ? [...collapsed, section] : collapsed.filter(s => s !== section))}>
              <Icon name={expanded ? 'down' : 'right'} />{section} <span>{items.length}</span>
            </button>
          </h3>
          {section === 'In progress' && <Summary id={connectionId} groups={groups} />}
        </header>
        {expanded && <ul ref={section === 'Failed' ? failures : undefined}>
          {items.map(item => <TransferRow key={item.id} item={item} connection={connection} />)}
        </ul>}
      </section>)}
    </div>
  </section>;
}
