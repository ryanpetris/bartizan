import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

export type { Spec, PublicSpec, PublicProfile, TabSummary } from './config-schema';

export function configurationDirectory(args: string[], cwd: string, defaultDirectory: string): string {
  const { values } = parseArgs({ args, options: { config: { type: 'string', multiple: true } }, strict: false, allowPositionals: true });
  const [path, ...extra] = values.config ?? [];
  if (extra.length) throw new Error('--config may only be specified once');
  if (path === undefined) return resolve(defaultDirectory);
  if (typeof path !== 'string' || !path || path.startsWith('--')) throw new Error('--config requires a directory path');
  if (path === '~') return homedir();
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
}
