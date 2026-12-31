import { useLayoutEffect, useRef, useState } from 'react';
import { formatBytes, type Connection, type Download } from '../shared';
import { childPath, parentPath, type FileEntry } from '../file-operations';
import { copy, type Conflict, type FileSystem } from '../file-system';
import { askFile } from './file-dialogs';
import { api, connectionOf, onViewActivated, openFiles, render, run, store } from './store';
import { Button, Icon, IconButton } from './ui';
import { Select } from './select';

export type Side = { fs: FileSystem; path: string; entries: FileEntry[]; viaLink?: boolean };

type Transfer = {
  id: number;
  expired?: boolean;
  viaLink?: boolean;
  connectionId: string; source: FileSystem; destination: FileSystem; path: string; to: string; entry: FileEntry;
  status: 'Queued' | 'Transferring' | 'Completed' | 'Cancelled' | 'Skipped' | 'Failed';
  bytes: number; started: number; finished?: number; controller: AbortController; error?: string;
};

let nextTransfer = 0;
const transfers: Transfer[] = [];
type Queue = { tail: Promise<void>; completedBytes: number };
const pending = new Map<string, Queue>();
const listeners = new Set<Refresh>();
type Refresh = (fs: FileSystem, path?: string, subtree?: string) => void;
export function onRefresh(listener: Refresh) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function refresh(fs: FileSystem, path?: string, subtree?: string) {
  for (const listener of listeners) listener(fs, path, subtree);
}
type Item = Transfer | Download;
const active = (item: Item) => 'state' in item ? item.state === 'progressing' : item.status === 'Queued' || item.status === 'Transferring';
const acknowledged = new Map<string, number>();

export function transferring(id: string) {
  return transfers.some(item => item.connectionId === id && active(item)) || connectionOf(id)?.downloads?.some(active);
}

export function endTransfers(id: string, removed: boolean) {
  pending.delete(id);
  if (removed) acknowledged.delete(id);
  for (let i = transfers.length - 1; i >= 0; i--) {
    const item = transfers[i];
    if (item.connectionId !== id) continue;
    item.expired = true;
    if (active(item)) {
      item.controller.abort();
      item.status = 'Cancelled';
      item.finished = Date.now();
    }
    if (removed) transfers.splice(i, 1);
  }
}

type Batch = { choice?: Conflict };

async function transfer(item: Transfer, batch: Batch, queue: Queue) {
  const { source, destination, controller, path, to } = item;
  if (controller.signal.aborted) return;
  item.status = 'Transferring';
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
        const answer = await askFile({ title: 'File already exists', detail: name,
          checkbox: 'Apply to remaining conflicts', actions: [...(replace ? ['Replace'] : []), 'Keep Both', 'Skip'] }, controller.signal);
        const waiting = performance.now() - start;
        item.started += waiting;
        if (!answer) { controller.abort(); return 'skip'; }
        const choice = answer.action === 'Replace' ? 'replace' : answer.action === 'Keep Both' ? 'keep' : 'skip';
        if (answer.checked) batch.choice = choice;
        return choice;
      },
      progress(bytes) { item.bytes += bytes; render(); },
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

function enqueue(item: Transfer, batch: Batch = {}) {
  Object.assign(item, { status: 'Queued', bytes: 0, finished: undefined, error: undefined, controller: new AbortController() });
  if (!transfers.includes(item)) transfers.push(item);
  const { controller, connectionId } = item;
  const queue = pending.get(connectionId) ?? { tail: Promise.resolve(), completedBytes: 0 };
  const next = queue.tail.then(() => controller.signal.aborted ? undefined : transfer(item, batch, queue));
  queue.tail = next;
  pending.set(connectionId, queue);
  void next.finally(() => { if (pending.get(connectionId)?.tail === next) pending.delete(connectionId); });
  render();
}
export function queue(connectionId: string, source: Side, target: Side) {
  const batch: Batch = {};
  for (const entry of source.entries) {
    const path = childPath(source.path, entry.name);
    enqueue({ id: nextTransfer++, connectionId, source: source.fs, destination: target.fs, viaLink: target.viaLink,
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

function status(item: Item) {
  if ('status' in item) return item.status === 'Transferring' ? item.source.connectionId ? 'Downloading' : 'Uploading' : item.status;
  if (item.state === 'completed') return 'Completed';
  if (item.state === 'cancelled') return 'Cancelled';
  if (item.state === 'failed') return 'Failed';
  if (!item.destination) return 'Choosing destination';
  if (item.publishing) return item.destination.remote ? 'Uploading' : 'Saving';
  return 'Downloading';
}

const received = (item: Item) => 'received' in item ? item.received : item.bytes;
const size = (item: Item) => 'total' in item ? item.total || undefined : item.entry.kind === 'file' ? item.entry.size : undefined;

function groupsFor(connection: Connection) {
  const groups: Record<Section, Item[]> = { 'In progress': [], Queued: [], Failed: [], Completed: [], Cancelled: [] };
  const add = (item: Item) => {
    const state = status(item);
    if (state === 'Queued' || state === 'Failed' || state === 'Cancelled') groups[state].push(item);
    else groups[active(item) ? 'In progress' : 'Completed'].push(item);
  };
  for (const item of transfers) if (item.connectionId === connection.id) add(item);
  for (const item of connection.downloads ?? []) add(item);
  return groups;
}

function unseen(id: string, failures: Item[]) {
  return failures.some(item => item.finished! > (acknowledged.get(id) ?? 0));
}

function percentage(bytes: number, total?: number) {
  return total == null ? undefined : Math.min(100, Math.floor(bytes / (total || 1) * 100));
}

function progress(id: string, groups: Record<Section, Item[]>) {
  const items = groups['In progress'].concat(groups.Queued);
  let bytes = items.some(item => 'entry' in item) ? pending.get(id)?.completedBytes ?? 0 : 0;
  let total: number | undefined = bytes;
  let up = 0, down = 0;
  for (const item of items) {
    const length = size(item);
    const remoteSave = 'state' in item && item.destination?.remote;
    // A remote save downloads to local storage before uploading the same bytes.
    bytes += received(item) + (remoteSave && item.publishing ? length ?? 0 : 0);
    total = length == null || total == null ? undefined : total + length * (remoteSave ? 2 : 1);
    const rate = speed(item);
    if (status(item) === 'Uploading') up += rate;
    if (status(item) === 'Downloading') down += rate;
  }
  return { bytes, total, percent: percentage(bytes, total), up, down };
}

function speed(item: Item) {
  if (!active(item) || !received(item)) return 0;
  const elapsed = ('state' in item ? Date.now() : performance.now()) - item.started;
  return elapsed > 0 ? received(item) * 1000 / elapsed : 0;
}

export function transferIndicator(connection: Connection) {
  const groups = groupsFor(connection);
  const count = groups['In progress'].length + groups.Queued.length;
  const { percent } = progress(connection.id, groups);
  return {
    count, error: unseen(connection.id, groups.Failed),
    ring: count > 0 && <svg className="transfer-ring" viewBox="0 0 24 24" role="progressbar" aria-label="Overall progress"
      aria-valuenow={percent} data-indeterminate={percent == null || undefined}>
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="12" r="10" pathLength="100" strokeDasharray={`${percent ?? 30} 100`} />
    </svg>,
  };
}

function cancel(id: string, item: Item) {
  if ('state' in item) return void run('browser', api.download(id, 'cancel', item.id), id);
  item.controller.abort();
  if (item.status === 'Queued') {
    item.status = 'Cancelled';
    item.finished = Date.now();
    render();
  }
}

function clearFinished(connection: Connection) {
  for (let i = transfers.length - 1; i >= 0; i--) {
    if (transfers[i].connectionId === connection.id && !active(transfers[i])) transfers.splice(i, 1);
  }
  if (connection.downloads?.some(item => !active(item))) void run('browser', api.download(connection.id, 'clear'), connection.id);
  render();
}

function matches(item: Item, query: string) {
  if (!query) return true;
  const fields = 'entry' in item ? ['Files', item.path, item.to] : [item.source, item.name, item.destination?.path];
  return [...fields, status(item), item.error].some(field => field?.toLowerCase().includes(query));
}

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });

function TransferRow({ connection, item }: { connection: Connection; item: Item }) {
  const file = 'entry' in item;
  const name = file ? item.entry.name : item.name;
  const destination = file ? { path: item.to, remote: !!item.destination.connectionId } : item.destination;
  const folder = destination && parentPath(destination.path);
  const state = status(item);
  const running = active(item) && state !== 'Queued';
  const upload = file ? !item.source.connectionId : state === 'Uploading';
  const direction = upload ? 'Upload' : 'Download';
  const total = size(item);
  const bytes = received(item);
  const partial = running || state === 'Cancelled' || state === 'Failed';
  const rate = speed(item);
  const showPhase = running && (!rate || state === 'Saving' || !file && destination?.remote);
  const show = state === 'Completed' && destination &&
    (destination.remote ? connection.status === 'connected' : store.state.capabilities.localFiles);

  // Files keeps the local side on the left, including when Keep Both changes the destination name.
  const [local, remote] = !file ? [name, name] : upload ? [item.path, item.to] : [item.to, item.path];
  const left = local.slice(local.lastIndexOf('/') + 1);
  const right = remote.slice(remote.lastIndexOf('/') + 1);
  const root = file && !store.state.capabilities.localFiles ? (upload ? item.source : item.destination).label : '';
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
          <><span className="transfer-source" data-tooltip={item.source}>{item.source}</span>
            {folder && <>{arrow}<Label text={destination?.remote ? connection.label + ' ' + folder : folder} /></>}</>}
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
      file && !item.expired && (state === 'Failed' || state === 'Cancelled') ?
        <IconButton icon="reload" label={'Retry ' + name} onClick={() => enqueue(item)} /> :
      show ? <IconButton icon="folder" label={'Show ' + name + ' in Folder'} onClick={() =>
        void openFiles(connection.id, destination.remote ? folder : undefined, destination.remote ? undefined : folder)} /> : <span />}
  </li>;
}

function Summary({ bytes, total, percent, down, up }: ReturnType<typeof progress>) {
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
  useLayoutEffect(() => onViewActivated(() => search.current?.focus()), []);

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
          {section === 'In progress' && <Summary {...progress(connectionId, groups)} />}
        </header>
        {expanded && <ul ref={section === 'Failed' ? failures : undefined}>
          {items.map(item => <TransferRow key={item.id} item={item} connection={connection} />)}
        </ul>}
      </section>)}
    </div>
  </section>;
}
