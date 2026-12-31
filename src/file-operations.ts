export type FileEntry = {
  name: string; kind: 'file' | 'directory' | 'link' | 'other'; size?: number; modified?: number;
  linkTarget?: 'file' | 'directory'; mode?: number; uid?: number; gid?: number;
};
export type Listing = { path: string; entries: FileEntry[] };
export type FileRequest =
  | { action: 'list'; path: string }
  | { action: 'stat'; path: string }
  | { action: 'mkdir'; path: string; mode?: number }
  | { action: 'delete'; path: string; names: string[] }
  | { action: 'move'; path: string; names: string[]; to: string }
  | { action: 'rename'; path: string; to: string; replace: boolean }
  | { action: 'chmod'; path: string; mode: number }
  | { action: 'open'; path: string; write: boolean; replace?: boolean }
  | { action: 'read'; handle: string }
  | { action: 'write'; handle: string; data: Uint8Array<ArrayBuffer> }
  | { action: 'close'; handle: string; commit?: boolean; mode?: number };
export type FileResult = Listing | FileEntry | Uint8Array | string | null | void;

export function childPath(directory: string, name: string) {
  if (!name || name === '.' || name === '..' || /[\/\0]/.test(name)) throw new Error('Invalid file name');
  return directory === '/' ? '/' + name : directory + '/' + name;
}
export function parentPath(path: string) { return path.slice(0, path.lastIndexOf('/')) || '/'; }
