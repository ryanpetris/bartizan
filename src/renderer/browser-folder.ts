import { parentPath, type FileEntry } from '../file-operations';
import type { FileSystem } from '../file-system';

export function browserFolder(root: FileSystemDirectoryHandle): FileSystem {
  const handles = new Map<string, { reader?: ReadableStreamDefaultReader<Uint8Array>; writer?: FileSystemWritableFileStream;
    created?: () => Promise<void> }>();
  async function directory(path: string) {
    let handle = root;
    for (const name of path.split('/').filter(Boolean)) handle = await handle.getDirectoryHandle(name);
    return handle;
  }
  async function stat(handle: FileSystemHandle): Promise<FileEntry> {
    if (handle.kind === 'directory') return { name: handle.name, kind: 'directory' };
    const { size, lastModified } = await (handle as FileSystemFileHandle).getFile();
    return { name: handle.name, kind: 'file', size, modified: lastModified };
  }
  async function lookup(parent: FileSystemDirectoryHandle, name: string): Promise<FileSystemHandle | undefined> {
    try { return await parent.getFileHandle(name); }
    catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return;
      if (error instanceof DOMException && error.name === 'TypeMismatchError') return parent.getDirectoryHandle(name);
      throw error;
    }
  }
  return {
    label: root.name, connectionId: null,
    async run(request) {
      if ('handle' in request) {
        const file = handles.get(request.handle);
        if (!file) throw new Error('File is closed');
        if (request.action === 'read') return (await file.reader!.read()).value ?? new Uint8Array();
        if (request.action === 'write') return file.writer!.write(Uint8Array.from(request.data));
        handles.delete(request.handle);
        if (file.reader) return file.reader.cancel();
        if (request.commit) {
          try { await file.writer!.close(); }
          catch (error) { await file.created?.(); throw error; }
        } else {
          try { await file.writer!.abort(); }
          finally { await file.created?.(); }
        }
        return;
      }
      const path = request.path === '.' ? '/' : request.path;
      if (request.action === 'list') {
        const folder = await directory(path);
        const entries: FileEntry[] = [];
        for await (const handle of folder.values()) entries.push(await stat(handle));
        return { path, entries };
      }
      if (request.action === 'delete') {
        const folder = await directory(path);
        for (const name of request.names) {
          try { await folder.removeEntry(name, { recursive: true }); }
          catch (error) { if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error; }
        }
        return;
      }
      const parent = await directory(parentPath(path));
      const name = path.split('/').pop()!;
      switch (request.action) {
        case 'mkdir':
          if (await lookup(parent, name)) throw new Error('Destination already exists');
          await parent.getDirectoryHandle(name, { create: true });
          return;
        case 'stat': {
          const handle = await lookup(parent, name);
          return handle ? stat(handle) : null;
        }
        case 'open': {
          const handle = crypto.randomUUID();
          if (request.write) {
            const existing = await lookup(parent, name);
            if (existing && !request.replace) throw new Error('Destination already exists');
            const file = await parent.getFileHandle(name, { create: true });
            const created = existing ? undefined : async () => {
              const current = await lookup(parent, name);
              if (current?.kind === 'file' && (await (current as FileSystemFileHandle).getFile()).size === 0) await parent.removeEntry(name);
            };
            try { handles.set(handle, { writer: await file.createWritable(), created }); }
            catch (error) { await created?.(); throw error; }
          } else {
            const file = await (await parent.getFileHandle(name)).getFile();
            handles.set(handle, { reader: file.stream().getReader() });
          }
          return handle;
        }
        default: throw new Error('This action is unavailable in the browser');
      }
    },
  };
}
