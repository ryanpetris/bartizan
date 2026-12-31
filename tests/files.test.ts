import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, stat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SshConnection } from '../src/main/ssh-connection';
import { browserFolder } from '../src/renderer/browser-folder';
import { Files } from '../src/backend/files';
import { childPath } from '../src/file-operations';
import { copy, remove, type FileSystem } from '../src/file-system';

async function directory(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'bartizan-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('file handles belong to their client and a cancelled replacement leaves the destination intact', async t => {
  const files = new Files();
  const root = await directory(t);
  const path = join(root, 'target');
  await writeFile(path, 'original');
  const handle = await files.run('a', { action: 'open', path, write: true, replace: true }) as string;
  await assert.rejects(files.run('b', { action: 'close', handle, commit: true }), /closed/);
  await files.run('a', { action: 'write', handle, data: Buffer.from('new') });
  await files.release('a');
  assert.equal(await readFile(path, 'utf8'), 'original');
  assert.deepEqual(await readdir(root), ['target']);
  await assert.rejects(files.run('a', { action: 'close', handle, commit: true }), /closed/);
});

test('a new file that appears during a transfer is never overwritten', async t => {
  const files = new Files();
  const root = await directory(t);
  const path = join(root, 'target');
  const handle = await files.run('a', { action: 'open', path, write: true }) as string;
  await writeFile(path, 'original');
  await assert.rejects(files.run('a', { action: 'close', handle, commit: true }), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'original');
  assert.deepEqual(await readdir(root), ['target']);
});

test('copy aborts mid-file and publishes only complete replacements', async t => {
  const files = new Files();
  const root = await directory(t);
  const fs: FileSystem = { label: 'Local', connectionId: null, run: request => files.run('a', request) };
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
  await remove(fs, join(root, 'link'));
  assert.deepEqual((await readdir(root)).sort(), ['input', 'output']);
});

test('file names cannot address a different directory', () => {
  for (const name of ['', '.', '..', '/file', 'a/b', 'bad\0name']) assert.throws(() => childPath('/dir', name));
  assert.equal(childPath('/', 'a file'), '/a file');
});

test('folder copies skip links and keep the mode of new files', async t => {
  const root = await directory(t);
  const files = new Files();
  const fs: FileSystem = { label: 'Local', connectionId: null, run: request => files.run('a', request) };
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

test('detaching while a file opens cleans up its temporary sibling', async t => {
  const files = new Files();
  const root = await directory(t);
  const opening = files.run('client', { action: 'open', path: join(root, 'target'), write: true });
  await files.release('client');
  await assert.rejects(opening, /closed/);
  assert.deepEqual(await readdir(root), []);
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

test('disconnect drains a browser upload before SSH stops without waiting for listings', async t => {
  const root = await directory(t);
  const path = join(root, 'source');
  await writeFile(path, 'contents');
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const writing = deferred(), written = deferred(), listing = deferred();
  const requests: string[] = [];
  const remote = new Files({
    connected: true,
    async file({ action }: { action: string }) {
      if (action === 'list') return listing.promise;
      requests.push(action);
      if (action === 'write') { writing.resolve(); await written.promise; }
    },
  } as unknown as SshConnection);
  const local = new Files();
  const controller = new AbortController();
  const read = remote.run('client', { action: 'list', path: '.' });
  const transfer = copy({
    source: { label: 'Local', connectionId: null, run: request => local.run('download', request) },
    destination: { label: 'Remote', connectionId: 'test', run: request => remote.run('download', request) },
    signal: controller.signal, async conflict() { return 'skip'; }, progress() {},
  }, path, '/target');
  await writing.promise;
  controller.abort();
  const cleanup = remote.release();
  written.resolve();
  await cleanup;
  assert.deepEqual(requests, ['stat', 'open', 'write', 'close', 'delete']);
  listing.resolve();
  await read;
  await assert.rejects(transfer);
});

test('interrupted folder copies keep owner access for retry and leave existing folders alone', async t => {
  const root = await directory(t);
  const files = new Files();
  const fs: FileSystem = { label: 'Local', connectionId: null, run: request => files.run('client', request) };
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
  const root = await directory(t);
  const path = join(root, 'source'), to = join(root, 'target');
  await writeFile(path, 'contents');
  await writeFile(to, 'original');
  const files = new Files();
  const destination: FileSystem = { label: 'Local', connectionId: null, run: request => files.run('client', request) };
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
