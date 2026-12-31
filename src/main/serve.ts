import { basename, dirname, join, resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const packaged = basename(root) === 'app.asar';
export const coreBinary = join(packaged ? dirname(root) : join(root, 'backend/target/debug'), 'bartizan-core');

export function serve(args: string[], directory: string): never {
  return process.execve!(coreBinary, [coreBinary, 'serve', ...args], {
    ...process.env,
    BARTIZAN_RENDERER: join(packaged ? root + '.unpacked' : root, 'out/renderer'),
    BARTIZAN_DATA_DIR: process.env.BARTIZAN_DATA_DIR ?? directory,
  });
}
