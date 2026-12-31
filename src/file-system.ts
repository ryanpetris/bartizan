import { childPath, type FileEntry, type Listing, type FileRequest, type FileResult } from './file-operations';

export type FileSystem = {
  label: string;
  connectionId: string | null;
  run(request: FileRequest): Promise<FileResult>;
};

export const list = (fs: FileSystem, path: string) => fs.run({ action: 'list', path }) as Promise<Listing>;
export const stat = (fs: FileSystem, path: string) => fs.run({ action: 'stat', path }) as Promise<FileEntry | null>;

export async function remove(fs: FileSystem, path: string) {
  const entry = await stat(fs, path);
  if (!entry) return;
  const directory = entry.kind === 'directory';
  if (directory) {
    for (const child of (await list(fs, path)).entries) await remove(fs, childPath(path, child.name));
  }
  await fs.run({ action: 'delete', path, directory });
}

export type Conflict = 'replace' | 'skip' | 'keep';
export type Copy = {
  source: FileSystem; destination: FileSystem; signal: AbortSignal;
  conflict(name: string, replace: boolean): Promise<Conflict>;
  resolved?(path: string, entry: FileEntry, to: string): void;
  committed?(bytes: number): void;
  progress(bytes: number): void;
  skipped?(): void;
};

async function unique(fs: FileSystem, path: string) {
  const dot = path.lastIndexOf('.');
  const split = dot > path.lastIndexOf('/') + 1 ? dot : path.length;
  for (let i = 2; ; ++i) {
    const candidate = path.slice(0, split) + ' (' + i + ')' + path.slice(split);
    if (!await stat(fs, candidate)) return candidate;
  }
}

export async function copy(job: Copy, path: string, to: string): Promise<string | undefined> {
  const { source, destination, signal } = job;
  signal.throwIfAborted();
  const entry = await stat(source, path);
  if (!entry) throw new Error('Source no longer exists');
  if (entry.kind !== 'file' && entry.kind !== 'directory') throw new Error('Cannot transfer ' + entry.name);
  let existing = await stat(destination, to);
  const folder = entry.kind === 'directory';
  if (existing && !(folder && existing.kind === 'directory')) {
    const choice = await job.conflict(to.split('/').pop()!, !folder && existing.kind === 'file');
    signal.throwIfAborted();
    if (choice === 'skip') return;
    if (choice === 'keep') { to = await unique(destination, to); existing = null; }
  }
  signal.throwIfAborted();
  job.resolved?.(path, entry, to);
  if (folder) {
    // The owner needs access to finish or retry the copy. Keep group and other access within the source mode.
    const mode = 0o700 | ((entry.mode ?? 0) & 0o077);
    if (!existing) await destination.run({ action: 'mkdir', path: to, mode });
    for (const item of (await list(source, path)).entries) {
      signal.throwIfAborted();
      if (item.kind !== 'file' && item.kind !== 'directory') { job.skipped?.(); continue; }
      if (!await copy(job, childPath(path, item.name), childPath(to, item.name))) job.skipped?.();
    }
    return to;
  }
  let writer: string | undefined;
  let received = 0;
  try {
    const reader = await source.run({ action: 'open', path, write: false }) as string;
    try {
      writer = await destination.run({ action: 'open', path: to, write: true, replace: !!existing }) as string;
      for (;;) {
        signal.throwIfAborted();
        const data = await source.run({ action: 'read', handle: reader }) as Uint8Array<ArrayBuffer>;
        if (!data.byteLength) break;
        signal.throwIfAborted();
        await destination.run({ action: 'write', handle: writer, data });
        received += data.byteLength;
        job.progress(data.byteLength);
      }
      if (entry.size != null && received < entry.size) throw new Error('Source size changed during transfer');
    } finally {
      await source.run({ action: 'close', handle: reader });
    }
    signal.throwIfAborted();
    const handle = writer;
    writer = undefined;
    const mode = existing?.mode ?? entry.mode;
    await destination.run({ action: 'close', handle, commit: true, mode: mode == null ? undefined : mode & 0o777 });
    job.committed?.(received);
    return to;
  } finally {
    if (writer) await destination.run({ action: 'close', handle: writer });
  }
}
