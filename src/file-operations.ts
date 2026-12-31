import { z } from 'zod';

export type FileEntry = {
  name: string; kind: 'file' | 'directory' | 'link' | 'other'; size?: number; modified?: number;
  linkTarget?: 'file' | 'directory'; mode?: number; uid?: number; gid?: number;
};
export type Listing = { path: string; entries: FileEntry[] };
const path = z.string().min(1).refine(value => !value.includes('\0'));
const handle = z.uuid();
export const fileRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), path }),
  z.object({ action: z.literal('stat'), path }),
  z.object({ action: z.literal('mkdir'), path, mode: z.int().min(0).max(0o777).optional() }),
  z.object({ action: z.literal('delete'), path, directory: z.boolean() }),
  z.object({ action: z.literal('rename'), path, to: path, replace: z.boolean() }),
  z.object({ action: z.literal('chmod'), path, mode: z.int().min(0).max(0o7777) }),
  z.object({ action: z.literal('open'), path, write: z.boolean(), replace: z.boolean().optional() }),
  z.object({ action: z.literal('read'), handle }),
  z.object({ action: z.literal('write'), handle, data: z.instanceof(Uint8Array) }),
  z.object({ action: z.literal('close'), handle, commit: z.boolean().optional(), mode: z.int().min(0).max(0o777).optional() }),
]);
export type FileRequest = z.infer<typeof fileRequest>;
export type FileResult = Listing | FileEntry | Uint8Array | string | null | void;

export function childPath(directory: string, name: string) {
  if (!name || name === '.' || name === '..' || /[\/\0]/.test(name)) throw new Error('Invalid file name');
  return directory === '/' ? '/' + name : directory + '/' + name;
}
export function parentPath(path: string) { return path.slice(0, path.lastIndexOf('/')) || '/'; }
