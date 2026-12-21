import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** A failed write must not leave a partial configuration for the loader. */
export function writeNew(file: string, source: string) {
  const fd = openSync(file, 'wx', 0o600);
  try {
    try { writeFileSync(fd, source); }
    finally { closeSync(fd); }
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
}

/** Replace an existing file only after the full write succeeds. */
export function writeAtomic(file: string, source: string): void {
  const mode = statSync(file).mode & 0o777;
  const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
  writeNew(temporary, source);
  try {
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}
