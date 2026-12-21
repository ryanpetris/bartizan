import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Replace an existing file only after the full write succeeds. */
export function writeAtomic(file: string, source: string): void {
  const mode = statSync(file).mode & 0o777;
  const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(fd, source); }
    finally { closeSync(fd); }
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}
