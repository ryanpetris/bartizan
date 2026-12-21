import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureConfiguration } from '../src/core/config';

export function writeProfiles(root: string, profiles: Record<string, string>, defaults?: string) {
  ensureConfiguration(root);
  if (defaults !== undefined) writeFileSync(join(root, 'defaults.yaml'), defaults);
  mkdirSync(join(root, 'profiles'), { recursive: true });
  for (const [id, source] of Object.entries(profiles)) writeFileSync(join(root, 'profiles', id + '.yaml'), source);
}
