import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, stat, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCore } from './config-fixture';
import { browserFolder } from '../src/renderer/browser-folder';
import { childPath } from '../src/file-operations';
import { copy, type FileSystem } from '../src/file-system';

async function localFiles(t: test.TestContext) {
  const { core, root } = await startCore(t);
  const directory = join(root, 'files');
  await mkdir(directory);
  const fs: FileSystem = { label: 'Local', connectionId: null, run: request => core.request('file', [null, request]) };
  return { root: directory, fs };
}

test('copy aborts mid-file and publishes only complete replacements', async t => {
  const { root, fs } = await localFiles(t);
  const path = join(root, 'input'), to = join(root, 'output');
  const data = Buffer.alloc(150000, 255);
  await writeFile(path, data);
  await writeFile(to, 'original');
  await chmod(to, 0o750);
  const controller = new AbortController();
  const job = { source: fs, destination: fs, signal: controller.signal, conflict: async () => 'replace' as const, progress() { controller.abort(); } };
  await assert.rejects(copy(job, path, to), { name: 'AbortError' });
  assert.equal(await readFile(to, 'utf8'), 'original');
  await copy({ ...job, signal: new AbortController().signal, progress() {} }, path, to);
  assert.deepEqual(await readFile(to), data);
  assert.equal((await stat(to)).mode & 0o777, 0o750);
  await symlink(to, join(root, 'link'));
  await fs.run({ action: 'delete', path: root, names: ['link'] });
  assert.deepEqual((await readdir(root)).sort(), ['input', 'output']);
});

test('file names cannot address a different directory', () => {
  for (const name of ['', '.', '..', '/file', 'a/b', 'bad\0name']) assert.throws(() => childPath('/dir', name));
  assert.equal(childPath('/', 'a file'), '/a file');
});

test('folder copies skip links and keep the mode of new files', async t => {
  const { root, fs } = await localFiles(t);
  const from = join(root, 'from'), to = join(root, 'to');
  await mkdir(from);
  await chmod(from, 0o750);
  await symlink(root, join(from, 'outside'));
  await writeFile(join(from, 'script'), 'contents');
  await chmod(join(from, 'script'), 0o755);
  let skipped = 0;
  await copy({
    source: fs, destination: fs, signal: new AbortController().signal,
    async conflict() { return 'skip'; }, progress() {}, skipped() { skipped++; },
  }, from, to);
  assert.equal(skipped, 1);
  assert.equal((await stat(to)).mode & 0o777, 0o750);
  assert.deepEqual(await readdir(to), ['script']);
  assert.equal((await stat(join(to, 'script'))).mode & 0o777, 0o755);
});

test('browser-local deletion removes selected trees and skips missing entries', async () => {
  const removed: string[] = [];
  const folder = browserFolder({
    async removeEntry(name: string, options: FileSystemRemoveOptions) {
      assert.equal(options.recursive, true);
      if (name === 'missing') throw new DOMException('Missing', 'NotFoundError');
      removed.push(name);
    },
  } as unknown as FileSystemDirectoryHandle);
  await folder.run({ action: 'delete', path: '/', names: ['tree', 'missing', 'file'] });
  assert.deepEqual(removed, ['tree', 'file']);
});

test('a failed browser save cleans up only its newly created empty file', async () => {
  for (const existing of [false, true]) {
    for (const commit of [false, true]) {
      let present = existing;
      const fail = async () => { throw new Error('Write failed'); };
      const folder = browserFolder({
        async getFileHandle(_: string, options?: FileSystemGetFileOptions) {
          if (!present && !options?.create) throw new DOMException('Missing', 'NotFoundError');
          present = true;
          return { kind: 'file', async getFile() { return { size: 0 }; },
            async createWritable() { return { close: fail, abort: fail }; } };
        },
        async removeEntry() { present = false; },
      } as unknown as FileSystemDirectoryHandle);
      const handle = await folder.run({ action: 'open', path: '/target', write: true, replace: existing }) as string;
      await assert.rejects(folder.run({ action: 'close', handle, commit }), /Write failed/);
      assert.equal(present, existing);
    }
  }
});

test('interrupted folder copies keep owner access for retry and leave existing folders alone', async t => {
  const { root, fs } = await localFiles(t);
  const from = join(root, 'from'), to = join(root, 'to');
  await mkdir(from);
  await writeFile(join(from, 'child'), 'contents');
  await chmod(from, 0o550);
  const controller = new AbortController();
  await assert.rejects(copy({ source: fs, destination: fs, signal: controller.signal,
    async conflict() { return 'skip'; }, progress() { controller.abort(); },
  }, from, to), { name: 'AbortError' });
  await chmod(from, 0o700);
  assert.equal((await stat(to)).mode & 0o777, 0o750);
  await copy({ source: fs, destination: fs, signal: new AbortController().signal,
    async conflict() { return 'skip'; }, progress() {},
  }, from, to);
  assert.equal((await stat(to)).mode & 0o777, 0o750);
  assert.equal(await readFile(join(to, 'child'), 'utf8'), 'contents');
});

test('losing the remote reader before publication preserves the local destination', async t => {
  const { root, fs: destination } = await localFiles(t);
  const path = join(root, 'source'), to = join(root, 'target');
  await writeFile(path, 'contents');
  await writeFile(to, 'original');
  const source: FileSystem = {
    label: 'Remote', connectionId: 'test',
    async run(request) {
      const result = await destination.run(request);
      if (request.action === 'close') throw new Error('SSH connection closed');
      return result;
    },
  };
  await assert.rejects(copy({ source, destination, signal: new AbortController().signal,
    async conflict() { return 'replace'; }, progress() {},
  }, path, to), /SSH connection closed/);
  assert.equal(await readFile(to, 'utf8'), 'original');
  assert.deepEqual((await readdir(root)).sort(), ['source', 'target']);
});
