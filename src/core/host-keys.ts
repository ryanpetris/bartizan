import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { hostKeyMismatch } from '../shared';

let plainTypes: Promise<string[]> | undefined;
export function plainKeyTypes() {
  return plainTypes ??= promisify(execFile)('ssh', ['-Q', 'key-plain'])
    .then(({ stdout }) => stdout.trim().split(/\s+/))
    .catch(error => { plainTypes = undefined; throw error; });
}

/** OpenSSH key comments are local labels and play no part in trust. */
export function keyMaterial(value: string) {
  return value.trim().split(/[ \t]+/, 2).join(' ');
}

async function checkKey(key: string) {
  const child = spawn('ssh-keygen', ['-l', '-f', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.on('error', () => {});
  child.stdin.end(key + '\n');
  const [status] = await once(child, 'close');
  return status === 0;
}

const checks = new Map<string, Promise<boolean>>();
let pending = Promise.resolve();

export async function validHostKey(value: string) {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) return false;
  const key = keyMaterial(value);
  if (!(await plainKeyTypes()).includes(key.split(' ')[0]!)) return false;
  const cached = checks.get(key);
  if (cached) return cached;
  // Zod checks array entries concurrently. Run one ssh-keygen at a time.
  const check = pending.then(() => checkKey(key)).catch(() => false);
  checks.set(key, check);
  pending = check.then(valid => { if (!valid) checks.delete(key); });
  return check;
}

export function hostKeyEntry(pins: string[], args: string[], types: string[]): string {
  const [reason, type, encoded] = args;
  if (reason === 'ORDER') return pins.map(key => `* ${key}\n`).join('');
  if (args.length !== 3 || !['HOSTNAME', 'ADDRESS'].includes(reason!)) throw new Error('Invalid host key lookup');
  if (!type || !types.includes(type)) throw new Error('Host verification requires a supported plain public key');
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid host key');
  const key = `${type} ${encoded}`;
  if (pins.length && !pins.includes(key)) throw new Error(hostKeyMismatch);
  return `* ${key}\n`;
}
