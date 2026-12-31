import { useId, useState } from 'react';
import { formatBytes } from '../shared';
import { childPath, parentPath, type FileEntry } from '../file-operations';
import { copy, type Conflict, type FileSystem } from '../file-system';
import { askFile } from './file-dialogs';
import { render, store } from './store';
import { Button, Icon, IconButton, moveFocus } from './ui';

export type Side = { fs: FileSystem; path: string; entries: FileEntry[]; viaLink?: boolean };

type Transfer = {
  id: number;
  expired?: boolean;
  viaLink?: boolean;
  connectionId: string; source: FileSystem; destination: FileSystem; path: string; to: string; entry: FileEntry;
  status: 'Queued' | 'Transferring' | 'Completed' | 'Cancelled' | 'Skipped' | 'Failed';
  bytes: number; started: number; controller: AbortController; error?: string;
};

let nextTransfer = 0;
const transfers: Transfer[] = [];
type Queue = { tail: Promise<void>; completedBytes: number; started: number };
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
const active = (item: Transfer) => item.status === 'Queued' || item.status === 'Transferring';

export function transferring(id: string) {
  return transfers.some(item => item.connectionId === id && active(item));
}

export function endTransfers(id: string, removed: boolean) {
  pending.delete(id);
  for (let i = transfers.length - 1; i >= 0; i--) {
    const item = transfers[i];
    if (item.connectionId !== id) continue;
    item.expired = true;
    if (active(item)) {
      item.controller.abort();
      item.status = 'Cancelled';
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
        queue.started += waiting;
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
    queue.completedBytes += committed;
    // Opening a folder link gives the pane a canonical path that differs from the drop path.
    refresh(destination, item.viaLink ? undefined : parentPath(item.to), item.entry.kind === 'directory' ? item.to : undefined);
    render();
  }
}

function enqueue(item: Transfer, batch: Batch = {}) {
  Object.assign(item, { status: 'Queued', bytes: 0, error: undefined, controller: new AbortController() });
  if (!transfers.includes(item)) transfers.push(item);
  const { controller, connectionId } = item;
  const queue = pending.get(connectionId) ?? { tail: Promise.resolve(), completedBytes: 0, started: performance.now() };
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
const tabs = ['Active', 'Completed', 'Failed'] as const;
type Tab = typeof tabs[number];
type Groups = Record<Tab, Transfer[]>;
const speed = (bytes: number, started: number) => formatBytes(bytes * 1000 / (performance.now() - started)) + '/s';
const size = (item: Transfer) => item.entry.kind === 'file' ? item.entry.size : undefined;

function Summary({ groups, failures }: { groups: Groups; failures(): void }) {
  const current = groups.Active.find(item => item.status === 'Transferring');
  if (!current) {
    if (groups.Active.length) return null;
    const skipped = groups.Completed.filter(item => item.status === 'Skipped').length;
    const cancelled = groups.Failed.filter(item => item.status === 'Cancelled').length;
    const completed = groups.Completed.length - skipped, failed = groups.Failed.length - cancelled;
    return <div className="transfer-summary">
      {completed > 0 && <span>{completed} completed</span>}
      {skipped > 0 && <span>{skipped} skipped</span>}
      {cancelled > 0 && <Button className="ghost" onClick={failures}>{cancelled} cancelled</Button>}
      {failed > 0 && <Button className="ghost transfer-failed" onClick={failures}>{failed} failed</Button>}
    </div>;
  }
  const queue = pending.get(current.connectionId)!;
  const bytes = queue.completedBytes + current.bytes;
  let total: number | undefined = queue.completedBytes;
  for (const item of groups.Active) {
    const length = size(item);
    if (length == null) { total = undefined; break; }
    total += length;
  }
  const download = !!current.source.connectionId;
  return <div className="transfer-summary">
    <span role="img" aria-label={download ? 'Download' : 'Upload'}><Icon name={download ? 'back' : 'forward'} /></span>
    {bytes > 0 && <span>{speed(bytes, queue.started)}</span>}
    <span>{formatBytes(bytes)}{total == null ? ' transferred' : ' / ' + formatBytes(total)}</span>
    <progress aria-label="Overall progress" max={total || 1} value={total == null ? undefined : bytes} />
    {total != null && <span>{total ? Math.min(100, Math.floor(bytes / total * 100)) : 0}%</span>}
  </div>;
}

function TransferName({ item }: { item: Transfer }) {
  const download = !!item.source.connectionId;
  const local = download ? item.to : item.path, remote = download ? item.path : item.to;
  const localName = local.slice(local.lastIndexOf('/') + 1), remoteName = remote.slice(remote.lastIndexOf('/') + 1);
  const root = store.state.capabilities.localFiles ? '' : (download ? item.destination : item.source).label;
  const arrow = <Icon name={download ? 'back' : 'forward'} />;
  return <div className="transfer-name" aria-description={download ? 'Download' : 'Upload'}>
    <div><span>{localName}</span>{localName !== remoteName && <>{arrow}<span>{remoteName}</span></>}</div>
    <small><span>{root}{parentPath(local)}</span>{arrow}<span>{parentPath(remote)}</span></small>
  </div>;
}

export function Transfers({ connectionId }: { connectionId: string }) {
  const [shown, show] = useState(false);
  const [tab, select] = useState<Tab>('Active');
  const id = useId();
  const groups: Groups = { Active: [], Completed: [], Failed: [] };
  for (const item of transfers) {
    if (item.connectionId !== connectionId) continue;
    if (active(item)) groups.Active.push(item);
    else if (item.status === 'Failed' || item.status === 'Cancelled') groups.Failed.push(item);
    else groups.Completed.push(item);
  }
  return <section className="file-transfers" aria-label="Transfers">
    <header>
      <Button className="ghost" icon={shown ? 'down' : 'up'} aria-expanded={shown} onClick={() => show(!shown)}>
        Transfers{!shown && groups.Active.length > 0 && ' (' + groups.Active.length + ')'}
      </Button>
      {!shown ? <Summary groups={groups} failures={() => { select('Failed'); show(true); }} /> : <>
        <div role="tablist" aria-label="Transfers" onKeyDown={event => {
          const key = event.key === 'ArrowLeft' ? 'ArrowUp' : event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
          if (moveFocus([...event.currentTarget.querySelectorAll('button')], key, true)) event.preventDefault();
        }}>
          {tabs.map(name => <button key={name} role="tab" id={id + name} aria-controls={id}
            aria-selected={tab === name} autoFocus={tab === name} tabIndex={tab === name ? 0 : -1} onFocus={() => select(name)} onClick={() => select(name)}>
            {name} ({groups[name].length})
          </button>)}
        </div>
        <Button className="ghost" disabled={!groups.Completed.length && !groups.Failed.length} onClick={() => {
          for (let i = transfers.length - 1; i >= 0; i--) {
            if (transfers[i].connectionId === connectionId && !active(transfers[i])) transfers.splice(i, 1);
          }
          render();
        }}>Clear Finished</Button>
      </>}
    </header>
    {shown && <div role="tabpanel" id={id} aria-labelledby={id + tab} key={tab}>
      {groups[tab].map(item => {
        const total = size(item);
        return <div className="transfer-row" key={item.id}>
          <TransferName item={item} />
          <span>{item.error ? item.error : item.status === 'Transferring' && item.bytes ? speed(item.bytes, item.started) : item.status}</span>
          <span>{formatBytes(item.bytes)}{total ? ' / ' + formatBytes(total) : ''}</span>
          {active(item) ? <IconButton icon="close" label={'Cancel ' + item.entry.name} onClick={() => {
            item.controller.abort();
            if (item.status === 'Queued') item.status = 'Cancelled';
            render();
          }} /> : !item.expired && (item.status === 'Failed' || item.status === 'Cancelled') ?
            <IconButton icon="reload" label={'Retry ' + item.entry.name} onClick={() => enqueue(item)} /> : <span />}
          {item.status === 'Transferring' && <progress max={total || 1} value={total ? item.bytes : undefined} />}
        </div>;
      })}
    </div>}
  </section>;
}
