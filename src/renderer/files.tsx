import { Movable } from './windows';
import { useLayoutEffect, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { childPath, parentPath, type FileEntry, type Listing } from '../file-operations';
import { formatBytes, type FilesTab, type FileTransfer, type Connection } from '../shared';
import { type Popout, popouts, api, connectionOf, remotePaths, render, store, useStore } from './store';
import { Button, Icon, IconButton } from './ui';
import { openMenu, type MenuItem } from './menu';
import { askFile, FileDialog, FileQuestions } from './file-dialogs';
import { browserFolder } from './browser-folder';
import { list, stat, type FileSystem } from '../file-system';
import { pendingDownloads, queue, refresh, onRefresh, type Side } from './transfers';
import './files.css';

const names = new Intl.Collator(undefined, { numeric: true });
const isFolder = (entry: FileEntry) => entry.kind === 'directory' || entry.linkTarget === 'directory';
const date = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const size = (file: FileEntry) => file.kind === 'file' && file.size != null ? formatBytes(file.size) : '';
const modified = (file: FileEntry) => file.modified != null ? date.format(file.modified) : '';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function useEndpoint(connectionId: string | null): FileSystem {
  const connection = connectionId ? connectionOf(connectionId) : undefined;
  const session = connection?.fileSession;
  return useMemo(() => ({
    connectionId, label: connection?.label ?? 'Local',
    run(request) {
      if (connectionId && !session) throw new Error('SSH connection closed');
      return api.file(session ?? null, request);
    },
  }), [connectionId, session, connection?.label]);
}

let dragging: Side | undefined;
type Picker = { id?: string; signal: AbortSignal; select(path: string, entry: FileEntry): void; open(path: string): void; navigate(path: string): void };
type Column = 'name' | 'size' | 'modified';
const selectPath = (input: HTMLInputElement | null) => input?.select();

function Pane({ origin, fs, start, target, location, transfer, picker, choose }: {
  origin?: string; fs: FileSystem; start: string; target?: Side; location?(side: Side): void;
  transfer?(source: Side, destination: Side): void; picker?: Picker; choose?: () => void;
}) {
  const remote = !!fs.connectionId;
  const connected = !fs.connectionId || connectionOf(fs.connectionId)?.status === 'connected';
  const [listing, setListing] = useState<Listing>();
  const path = listing?.path ?? start;
  const [request, navigate] = useState({ path: start });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [hidden, showHidden] = useState(false);
  const [editing, edit] = useState(false);
  const [over, highlight] = useState<string>();
  const [selected, select] = useState<string[]>([]);
  const [sort, order] = useState<{ by: Column; direction: number }>({ by: 'name', direction: 1 });
  const history = useRef<{ back: string[]; forward: string[] }>({ back: [], forward: [] });
  const anchor = useRef<string>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const crumbs = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (crumbs.current) crumbs.current.scrollLeft = crumbs.current.scrollWidth;
  }, [path, editing]);
  const disabled = !listing || !connected || busy;
  const items = useMemo(() => (listing?.entries ?? []).filter(e => hidden || !e.name.startsWith('.')).sort((a, b) =>
    Number(isFolder(b)) - Number(isFolder(a)) ||
    sort.direction * (sort.by === 'name' ? names.compare(a.name, b.name) : (a[sort.by] ?? 0) - (b[sort.by] ?? 0))),
  [listing, hidden, sort]);
  const chosen = items.filter(item => selected.includes(item.name));
  const side = { fs, path, entries: chosen };
  const send = remote ? 'Download' : 'Upload';
  useEffect(() => {
    let current = true;
    if (!connected) { setListing(undefined); setBusy(false); return; }
    setBusy(true);
    void list(fs, request.path).then(result => {
      if (!current) return;
      if (result.path !== listing?.path) {
        select([]); anchor.current = undefined;
        scroll.current?.scrollTo(0, 0);
      }
      setListing(result);
      location?.({ fs, path: result.path, entries: [] });
      picker?.navigate(result.path);
    }).catch(error => { if (current) setError(message(error)); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [request, fs, connected]);
  useEffect(() => onRefresh((changed, directory, subtree) => {
    if (changed.connectionId !== fs.connectionId || (!remote && !store.state.capabilities.localFiles && changed !== fs)) return;
    if ((!picker && directory === undefined) || path === directory || (subtree && (path === subtree || path.startsWith(subtree + '/'))))
      navigate(current => busy ? { ...current } : { path });
  }), [fs, path, busy]);
  const go = (next: string, direction?: 'back' | 'forward') => {
    edit(false); setError('');
    if (next !== path) {
      history.current[direction === 'back' ? 'forward' : 'back'].push(path);
      if (!direction) history.current.forward = [];
    }
    navigate({ path: next });
  };
  const step = (direction: 'back' | 'forward') => {
    const next = history.current[direction].pop();
    if (next) go(next, direction);
  };
  const open = (file: FileEntry) => {
    const next = childPath(path, file.name);
    if (isFolder(file)) go(next);
    else if (file.kind === 'file' || file.kind === 'link') {
      if (picker && (file.kind === 'file' || file.linkTarget === 'file')) picker.open(next);
      else if (target && !disabled) transfer?.({ ...side, entries: [file] }, target);
    }
  };
  const chooseEntry = (event: MouseEvent, entry: FileEntry) => {
    const { name } = entry;
    if (!picker && event.shiftKey && anchor.current) {
      const bounds = [items.findIndex(item => item.name === anchor.current), items.indexOf(entry)];
      select(items.slice(Math.max(0, Math.min(...bounds)), Math.max(...bounds) + 1).map(item => item.name));
    } else {
      anchor.current = name;
      select(!picker && (event.ctrlKey || event.metaKey) ? selected.includes(name) ? selected.filter(n => n !== name) : [...selected, name] : [name]);
    }
    picker?.select(path, entry);
  };
  async function action(kind: string, entries: FileEntry[]) {
    const entry = entries[0];
    const full = entry && childPath(path, entry.name);
    const names = entries.map(file => file.name);
    setError('');
    try {
      if (kind === 'Delete') {
        if (!await askFile({ origin, title: 'Delete permanently?', detail: entries.length === 1 ? full : entries.length + ' items', actions: ['Delete'] })) return;
        await fs.run({ action: 'delete', path, names });
      } else if (kind === 'Properties') {
        const mode = entry.mode == null || entry.kind === 'link' ? undefined : entry.mode.toString(8).padStart(3, '0');
        const answer = await askFile({ origin, title: 'Properties', detail: <><strong>{entry.name}</strong><div className="mono">{full}</div>
          <div>{[entry.kind, size(entry), modified(entry)].filter(Boolean).join(' · ')}</div>
          {entry.uid != null && <div>UID {entry.uid} · GID {entry.gid}</div>}</>,
          field: mode ? 'Permissions (octal)' : undefined, initial: mode, actions: [mode ? 'Apply' : 'OK'] });
        if (!mode || !answer || answer.value === mode) return;
        if (!/^[0-7]{3,4}$/.test(answer.value)) throw new Error('Invalid permissions');
        await fs.run({ action: 'chmod', path: full, mode: parseInt(answer.value, 8) });
      } else {
        const answer = await askFile({ origin, pickerId: picker?.id, title: kind, actions: [kind === 'New Folder' ? 'Create' : kind],
          field: kind === 'Move' ? 'Destination folder' : 'Name', initial: kind === 'Rename' ? entry.name : kind === 'Move' ? path : '' }, picker?.signal);
        if (!answer) return;
        if (kind === 'New Folder') await fs.run({ action: 'mkdir', path: childPath(path, answer.value) });
        else if (kind === 'Rename') await fs.run({ action: 'rename', path: full, to: childPath(path, answer.value), replace: false });
        else {
          if (!answer.value.startsWith('/')) throw new Error('Enter an absolute path');
          const destination = answer.value.replace(/\/+$/, '') || '/';
          try {
            await fs.run({ action: 'move', path, names, to: destination });
          } finally {
            select([]); refresh(fs, destination); refresh(fs, path);
          }
          return;
        }
      }
      select([]); refresh(fs, path);
    } catch (error) { setError(message(error)); }
  }
  function menu(at: Element | { x: number; y: number; ownerDocument: Document }, entries: FileEntry[]) {
    const options: MenuItem[] = [];
    if (entries.length === 1 && isFolder(entries[0])) options.push({ label: 'Open', action: () => open(entries[0]) });
    if (entries.length && transfer) options.push({ label: send, disabled: !target, action: () => transfer({ ...side, entries }, target!) });
    const add = (label: string) => options.push({ label, action: () => void action(label, entries) });
    add('New Folder');
    if (entries.length) {
      if (remote || store.state.capabilities.localFiles) {
        if (entries.length === 1) add('Rename');
        add('Move');
      }
      add('Delete');
      if (entries.length === 1) add('Properties');
    }
    openMenu(at, options);
  }
  const dropTarget = (event: DragEvent) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-folder]');
    return row ? { ...side, path: childPath(path, row.dataset.folder!), viaLink: row.hasAttribute('data-link') } : side;
  };
  const parts = path === '.' ? [] : path.split('/').filter(Boolean);
  const directions = ['back', 'forward'] as const;
  return <section className="file-pane" aria-label={remote ? 'Remote files' : 'Local files'} data-drop={over === path || undefined}
    onDragOver={event => {
      if (!dragging || !transfer || disabled || dragging.fs === fs) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; highlight(dropTarget(event).path);
    }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) highlight(undefined); }}
    onDrop={event => {
      event.preventDefault(); highlight(undefined);
      if (dragging && dragging.fs !== fs && transfer && !disabled) transfer(dragging, dropTarget(event));
      dragging = undefined;
    }}>
    {!picker && <header className="file-head">
      <Icon name={remote ? 'sessions' : 'display'} /><strong>{remote ? 'Remote' : 'Local'}</strong>
      {remote && <span>{fs.label}</span>}
      {choose && <Button className="ghost" onClick={choose}>{fs.label}</Button>}
      <div className="spacer" />
      <IconButton icon="more" label="File actions" disabled={disabled} onClick={event => menu(event.currentTarget, chosen)} />
    </header>}
    <div className="file-tools">
      {directions.map(key => <IconButton key={key} icon={key} label={key === 'back' ? 'Back' : 'Forward'} disabled={!history.current[key].length} onClick={() => step(key)} />)}
      <IconButton icon="up" label="Up one folder" disabled={path === '/'} onClick={() => go(parentPath(path))} />
      {editing ? <input autoFocus aria-label="Path" className="input file-crumbs mono" defaultValue={path} ref={selectPath}
        onBlur={({ currentTarget }) => {
          // Moving the picker between windows blurs the editor without leaving the field.
          if (!picker || (currentTarget.ownerDocument.hasFocus() && currentTarget.closest('dialog')?.open)) edit(false);
        }}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); edit(false); } if (event.key === 'Enter') go(event.currentTarget.value); }} /> :
        <div className="file-crumbs" ref={crumbs} onClick={() => edit(true)}>
          <button onClick={event => { event.stopPropagation(); go('/'); }}>/</button>
          {parts.map((part, index) => <button key={index} onClick={event => { event.stopPropagation(); if (index === parts.length - 1) edit(true); else go('/' + parts.slice(0, index + 1).join('/')); }}>
            {index > 0 && <Icon name="right" />}{part}</button>)}
        </div>}
      <IconButton icon="reload" label="Refresh" onClick={() => go(path)} />
      <IconButton icon="plus" label="New Folder" disabled={disabled} onClick={() => void action('New Folder', [])} />
    </div>
    <div className="file-row file-columns">
      {(['name', 'size', 'modified'] as const).map(by => <button key={by} onClick={() => order({ by, direction: sort.by === by ? -sort.direction : 1 })}>
        {by}{sort.by === by && <Icon name={sort.direction > 0 ? 'up' : 'down'} />}</button>)}
    </div>
    {error && <div className="file-error" role="alert">{error}<IconButton label="Dismiss" icon="close" onClick={() => setError('')} /></div>}
    <div className="file-list" ref={scroll} role="listbox" aria-label={fs.label} aria-multiselectable={!picker} aria-busy={busy}
      onClick={event => { if (event.target === event.currentTarget) select([]); }}
      onContextMenu={event => { if (!picker && !disabled) { event.preventDefault(); menu({ x: event.clientX, y: event.clientY, ownerDocument: event.currentTarget.ownerDocument }, []); } }}
      onKeyDown={event => {
        if (event.key === 'Backspace') go(parentPath(path));
        if (!picker && (event.metaKey || event.ctrlKey) && event.key === 'a') { event.preventDefault(); select(items.map(file => file.name)); }
        if (!picker && event.key === 'F2' && chosen.length === 1) void action('Rename', chosen);
        if (!picker && event.key === 'Delete' && chosen.length) void action('Delete', chosen);
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const next = event.key === 'ArrowUp' ? 'previousElementSibling' : 'nextElementSibling';
          const row = (event.target as HTMLElement).closest('.file-row')?.[next] as HTMLButtonElement;
          if (row) { event.preventDefault(); row.focus(); row.click(); }
        }
      }}>
      {!connected ? <div className="file-empty">Disconnected</div> : !items.length && !error && <div className="file-empty">{busy ? 'Loading…' : 'Empty folder'}</div>}
      {items.map(file => <button role="option" type="button" key={file.name} className="file-row" aria-selected={selected.includes(file.name)}
        data-folder={isFolder(file) ? file.name : undefined} data-link={file.linkTarget} data-drop={over === childPath(path, file.name) || undefined}
        aria-description={file.kind === 'link' ? file.linkTarget === 'directory' ? 'Folder link' : file.linkTarget === 'file' ? 'File link' : 'Symbolic link' : undefined}
        draggable={!picker} onDragStart={event => {
          const entries = selected.includes(file.name) ? chosen : [file];
          select(entries.map(e => e.name)); dragging = { fs, path, entries };
          event.dataTransfer.effectAllowed = 'copy'; event.dataTransfer.setData('application/x-bartizan-files', 'files');
        }} onDragEnd={() => { dragging = undefined; highlight(undefined); }}
        onClick={event => chooseEntry(event, file)} onDoubleClick={() => open(file)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (!event.repeat) open(file); } }}
        onContextMenu={event => {
          event.preventDefault(); event.stopPropagation();
          if (picker || disabled) return;
          if (!selected.includes(file.name)) select([file.name]);
          menu({ x: event.clientX, y: event.clientY, ownerDocument: event.currentTarget.ownerDocument }, selected.includes(file.name) ? chosen : [file]);
        }}>
        <span>
          <span className="file-icon">
            <Icon name={isFolder(file) ? 'folder' : file.kind === 'link' && !file.linkTarget ? 'link' : 'file'} />
            {file.linkTarget && <Icon name="link" className="link-badge" />}
          </span>
          <b>{file.name}</b>
        </span>
        <span>{size(file)}</span><span>{modified(file)}</span>
      </button>)}
    </div>
    <footer className="file-foot">
      <span>{chosen.length ? chosen.length + ' selected' : items.length + (items.length === 1 ? ' item' : ' items')}</span>
      <div className="spacer" />{remote && 'SFTP'}
      <IconButton icon={hidden ? 'eye' : 'eye-off'} label="Show hidden files" aria-pressed={hidden} onClick={() => { select([]); showHidden(!hidden); }} />
    </footer>
  </section>;
}

function Explorer({ tab }: { tab: FilesTab }) {
  const remote = useEndpoint(tab.connectionId);
  const desktop = useEndpoint(null);
  const [local, setLocal] = useState(() => store.state.capabilities.localFiles ? desktop : undefined);
  const [left, setLeft] = useState<Side>();
  const [right, setRight] = useState<Side>();
  const path = right?.path;
  useLayoutEffect(() => {
    if (!path) return;
    remotePaths.set(tab.id, path);
    render();
    return () => { remotePaths.delete(tab.id); };
  }, [tab.id, path]);
  const [error, setError] = useState('');
  const choose = async () => {
    try {
      const picker = (window as Window & { showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
      if (!picker) throw new Error('Folder access unavailable in this browser');
      const folder = await picker.call(window, { mode: 'readwrite' });
      setLeft(undefined); setLocal(browserFolder(folder)); setError('');
    } catch (error) { if ((error as Error).name !== 'AbortError') setError(message(error)); }
  };
  const transfer = (source: Side, target: Side) => queue(tab.connectionId, tab.id, source, target);
  const origin = 'files:' + tab.id;
  const child = popouts.get(origin);
  return <Movable target={child?.content}><div className="files-view" hidden={!child && (store.selection?.kind !== 'files' || store.selection.id !== tab.id)}>
    <div className="file-panes">
      {local ? <Pane origin={origin} fs={local} start={tab.localDirectory ?? "."} location={setLeft} target={right?.fs === remote ? right : undefined}
        transfer={transfer} choose={store.state.capabilities.localFiles ? undefined : choose} /> :
        <section className="file-pane file-empty"><Button icon="folder" onClick={choose}>Choose Local Folder</Button>{error && <p role="alert">{error}</p>}</section>}
      <Pane origin={origin} fs={remote} start={tab.directory ?? '.'} location={setRight} target={left} transfer={transfer} />
    </div>
  </div></Movable>;
}
export function Files() {
  useStore();
  return store.state.files.map(tab => <Explorer key={tab.id} tab={tab} />);
}

let choose: ((path?: string) => void) | undefined;
export function chooseLocalFile() {
  return new Promise<string | undefined>(resolve => { choose = resolve; render(); });
}

type Save = { connection: Connection; item: FileTransfer };
export function FileDialogs() {
  const pickers = new Map<Popout | undefined, string | undefined>();
  if (choose) pickers.set(undefined, undefined);
  return <>
    {choose && <FilePicker done={path => { choose?.(path); choose = undefined; render(); }} />}
    {pendingDownloads().map(item => {
      const connection = connectionOf(item.connectionId);
      if (!connection) return null;
      const owner = popouts.get('tab:' + item.tabId);
      const active = !pickers.has(owner);
      if (active) pickers.set(owner, item.id);
      return <FilePicker key={item.id} owner={owner} active={active} save={{ connection, item }} />;
    })}
    <FileQuestions pickers={pickers} />
  </>;
}

function FilePicker({ done, save, owner, active }: {
  done?(path?: string): void; save?: Save; owner?: Popout; active?: boolean;
}) {
  const origin = save && 'tab:' + save.item.tabId;
  const [remote, setRemote] = useState(false);
  const id = remote ? save!.connection.id : null;
  const fs = useEndpoint(id);
  const [folder, setFolder] = useState('');
  const [name, setName] = useState(save?.item.entry.name ?? '');
  const [error, setError] = useState('');
  const [confirmation] = useState(() => new AbortController());
  useEffect(() => () => confirmation.abort(), [confirmation]);
  const cancel = () => {
    if (save) void api.cancelTransfer(save.connection.id, save.item.id);
    else done?.();
  };
  const accept = async (path: string) => {
    if (!save) return done?.(path);
    setError('');
    try {
      const existing = await stat(fs, path);
      if (existing && existing.kind !== 'file') throw new Error('Destination already exists');
      if (existing && !await askFile({ origin, pickerId: save.item.id, title: 'Replace file?', detail: existing.name, actions: ['Replace'] }, confirmation.signal)) return;
      await api.saveDownload(save.item.workspaceId!, save.item.id, { path, remote, replace: !!existing });
    } catch (error) { setError(message(error)); }
  };
  function submit() {
    try { void accept(childPath(folder, name)); }
    catch (error) { setError(message(error)); }
  }
  return <FileDialog owner={owner} active={active} className="file-picker" title={save ? 'Save File' : 'Open File'} cancel={cancel}>
    {save && <div className="file-picker-sources">
      {[false, true].map(side => <Button key={String(side)} aria-pressed={side === remote}
        onClick={() => { if (side !== remote) { setFolder(''); setRemote(side); setError(''); } }}>
        {side ? save.connection.label : 'Local'}
      </Button>)}
    </div>}
    <Pane origin={origin} key={id ?? 'local'} fs={fs} start="." picker={{
      id: save?.item.id, signal: confirmation.signal,
      navigate(path) { setFolder(path); if (!save) setName(''); },
      select(_, file) { if (file.kind === 'file' || (!save && file.linkTarget === 'file')) setName(file.name); else if (!save) setName(''); },
      open: path => void accept(path),
    }} />
    {error && <div className="file-error" role="alert">{error}</div>}
    <footer className="dialog-actions">
      {save ? <input className="input" aria-label="File name" data-initial value={name} onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && folder && name) submit(); }} /> : <span>{name}</span>}
      <Button onClick={cancel}>Cancel</Button>
      <Button className="primary" disabled={!folder || !name} onClick={submit}>{save ? 'Save' : 'Open'}</Button>
    </footer>
  </FileDialog>;
}
