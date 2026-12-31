import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { coreBinary } from './ssh';

export function keyMaterial(value: string) {
  return value.trim().split(/[ \t]+/, 2).join(' ');
}

export async function validHostKey(value: string) {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) return false;
  const child = spawn(coreBinary, ['check-key'], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.on('error', () => {});
  child.stdin.end(keyMaterial(value));
  const [status] = await once(child, 'close');
  return status === 0;
}
