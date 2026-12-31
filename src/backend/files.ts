import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { chmod, constants, copyFile, link, lstat, stat as follow, mkdir, open, readdir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { fileRequest, parentPath, childPath, type FileEntry, type FileRequest, type FileResult } from '../file-operations';
import type { SshConnection } from '../main/ssh-connection';

async function stat(path: string): Promise<FileEntry | null> {
  try {
    const info = await lstat(path);
    const target = info.isSymbolicLink() ? await follow(path).catch(() => undefined) : undefined;
    return {
      linkTarget: target?.isDirectory() ? 'directory' : target?.isFile() ? 'file' : undefined,
      name: basename(path), size: info.size, modified: info.mtimeMs, mode: info.mode & 0o7777, uid: info.uid, gid: info.gid,
      kind: info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function local(request: Exclude<FileRequest, { handle: string } | { action: 'open' }>): Promise<FileResult> {
  const { path } = request;
  switch (request.action) {
    case 'list': {
      const dir = await realpath(path === '.' ? homedir() : path);
      const entries: FileEntry[] = [];
      for (const name of await readdir(dir)) {
        const entry = await stat(join(dir, name));
        if (entry) entries.push(entry);
      }
      return { path: dir, entries };
    }
    case 'stat': return stat(path);
    case 'mkdir':
      await mkdir(path, request.mode);
      if (request.mode != null) await chmod(path, request.mode);
      return;
    case 'delete': return request.directory ? rmdir(path) : unlink(path);
    case 'chmod': return chmod(path, request.mode);
    case 'rename':
      if (!request.replace && await stat(request.to)) throw new Error('Destination already exists');
      return rename(path, request.to);
  }
}

type OpenFile = {
  owner: string; opened?: boolean; local?: FileHandle;
  target?: { path: string; temporary: string; replace: boolean };
};

async function publishNew(temporary: string, path: string) {
  try { await link(temporary, path); }
  catch (error) {
    if (!['ENOTSUP', 'EPERM', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    await copyFile(temporary, path, constants.COPYFILE_EXCL);
  }
  await unlink(temporary);
}

async function finish(ssh: SshConnection | undefined, handle: string, file: OpenFile, commit = false, mode?: number) {
  const { target } = file;
  let published = false;
  try {
    if (ssh) await ssh.file({ action: 'close', handle });
    else await file.local!.close();
    if (target && commit) {
      const { temporary, path, replace } = target;
      if (mode != null && mode !== 0o600) {
        if (ssh) await ssh.file({ action: 'chmod', path: temporary, mode, optional: !replace });
        else await chmod(temporary, mode);
      }
      if (ssh) await ssh.file({ action: 'rename', path: temporary, to: path, replace });
      else if (replace) await rename(temporary, path);
      else await publishNew(temporary, path);
      published = true;
    }
  } finally {
    if (target && !published) {
      if (ssh?.connected) await ssh.file({ action: 'delete', path: target.temporary, directory: false });
      else if (!ssh) await unlink(target.temporary);
    }
  }
}

/** A transfer belongs to one client and one SSH connection attempt. */
export class Files {
  private handles = new Map<string, OpenFile>();
  private writes = new Set<Promise<unknown>>();
  private closed = false;
  constructor(private ssh?: SshConnection) {}

  async run(owner: string, input: unknown) {
    if (this.closed) throw new Error('File is closed');
    const request = fileRequest.parse(input);
    const writing = request.action === 'open' ? request.write : 'handle' in request && this.handles.get(request.handle)?.target;
    const operation = this.execute(owner, request);
    return writing ? this.trackWrite(operation) : operation;
  }

  private async trackWrite<T>(operation: Promise<T>) {
    this.writes.add(operation);
    try { return await operation; }
    finally { this.writes.delete(operation); }
  }

  private async execute(owner: string, request: FileRequest): Promise<FileResult> {
    const { ssh } = this;
    if (request.action === 'open') {
      const handle = randomUUID();
      const target = request.write ? {
        path: request.path, temporary: childPath(parentPath(request.path), '.bartizan-' + handle), replace: !!request.replace,
      } : undefined;
      const path = target?.temporary ?? request.path;
      const file: OpenFile = { owner, target };
      this.handles.set(handle, file);
      try {
        if (ssh) await ssh.file({ action: 'open', path, handle, write: request.write });
        else file.local = await open(path, request.write ? 'wx' : 'r', 0o600);
      } catch (error) { this.handles.delete(handle); throw error; }
      if (!this.handles.has(handle)) {
        await finish(ssh, handle, file);
        throw new Error('File is closed');
      }
      file.opened = true;
      return handle;
    }
    if (!('handle' in request)) return ssh ? await ssh.file(request) as FileResult : local(request);
    const { handle } = request;
    const file = this.handles.get(handle);
    if (!file || file.owner !== owner) throw new Error('File is closed');
    switch (request.action) {
      case 'close':
        this.handles.delete(handle);
        return finish(ssh, handle, file, request.commit, request.mode);
      case 'read': {
        if (ssh) return Uint8Array.from(Buffer.from(await ssh.file(request) as string, 'base64'));
        const buffer = new Uint8Array(64 * 1024);
        const { bytesRead } = await file.local!.read(buffer);
        return buffer.subarray(0, bytesRead);
      }
      case 'write':
        if (ssh) await ssh.file({ ...request, data: Buffer.from(request.data).toString('base64') });
        else await file.local!.writeFile(request.data);
    }
  }
  async release(owner?: string) {
    if (!owner) {
      this.closed = true;
      await Promise.allSettled(this.writes);
    }
    const closing = [];
    for (const [handle, file] of this.handles) {
      if (owner && file.owner !== owner) continue;
      this.handles.delete(handle);
      if (!file.opened || (!owner && this.ssh && !file.target)) continue;
      const cleanup = finish(this.ssh, handle, file);
      closing.push(file.target ? this.trackWrite(cleanup) : cleanup);
    }
    await Promise.allSettled(closing);
  }
}
