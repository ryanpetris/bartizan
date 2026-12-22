import { parseDocument, stringify, YAMLParseError } from 'yaml';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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

/** Reads a configuration as UTF-8 text. */
export function readConfiguration(file: string): string {
  if (!statSync(file).isFile()) throw new Error(`${file}: Configuration must be a regular file`);
  const bytes = readFileSync(file);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`${file}: Configuration is not valid UTF-8`); }
}

export function stringifyConfiguration(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}

/** Parser messages include source lines that may contain credentials. */
export function parseConfiguration(file: string, source = readConfiguration(file)): unknown {
  try {
    const document = parseDocument(source);
    if (document.errors.length) throw document.errors[0];
    return document.contents === null ? {} : document.toJS();
  } catch (error) {
    const position = error instanceof YAMLParseError && error.linePos?.[0];
    throw new Error(`${file}${position ? `:${position.line}:${position.col}` : ''}: Invalid YAML`);
  }
}
