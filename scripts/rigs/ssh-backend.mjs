import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { publicKeyOf, startSshd, withDirectory } from './lib/harness.mjs';

await withDirectory('backend', async (root, cleanup) => {
  const passphrase = randomBytes(12).toString('hex');
  const server = await startSshd(root, { passphrase, config: 'AuthenticationMethods publickey,publickey\nSubsystem sftp internal-sftp\n' });
  cleanup(server.stop);
  const second = join(root, 'second');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', second]);
  await appendFile(server.identity + '.pub', await readFile(second + '.pub'));
  const child = spawn('backend/target/debug/bartizan-ssh', [], { stdio: ['pipe', 'pipe', 'inherit'] });
  cleanup(() => child.kill());
  const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
  async function next(event) {
    const line = await events.next();
    assert.ok(!line.done, server.log());
    const message = JSON.parse(line.value);
    assert.equal(message.event, event, JSON.stringify(message));
    return message;
  }
  async function file(action, options) {
    send({ op: 'file', id: 'test', action, ...options });
    const reply = await next('file');
    assert.ifError(reply.error);
    return reply.value;
  }
  send({ host: server.host, port: server.port, user: userInfo().username, method: 'key', keys: [server.identity, second], pins: [], trust: 'ask' });
  await next('info');
  assert.equal((await next('prompt')).prompt, publicKeyOf(server.hostKey));
  send({ op: 'answer', value: 'once' });
  await next('info');
  assert.equal((await next('prompt')).kind, 'passphrase');
  send({ op: 'answer', value: passphrase });
  await next('ready');
  send({ op: 'open', id: 'command', command: 'printf hello; exit 7' });
  await next('open');
  assert.equal(Buffer.from((await next('data')).data, 'base64').toString(), 'hello');
  send({ op: 'ack', id: 'command' });
  assert.equal((await next('exit')).code, 7);
  const tcp = createServer(socket => socket.end('bytes'));
  tcp.listen(0, server.host);
  cleanup(() => tcp.close());
  await once(tcp, 'listening');
  send({ op: 'open', id: 'tcp', tcp: { host: server.host, port: tcp.address().port } });
  await next('open');
  assert.equal(Buffer.from((await next('data')).data, 'base64').toString(), 'bytes');
  send({ op: 'ack', id: 'tcp' });
  await next('eof');
  send({ op: 'eof', id: 'tcp' });
  await next('exit');
  const path = join(root, 'sample');
  const handle = 'transfer';
  const data = randomBytes(120000);
  await file('open', { path, handle, write: true });
  assert.equal((await file('stat', { path })).mode, 0o600);
  await file('write', { handle, data: data.toString('base64') });
  await file('close', { handle });
  assert.deepEqual(await readFile(path), data);
  const { entries } = await file('list', { path: root });
  assert.equal(entries.find(entry => entry.name === 'sample').size, data.length);
  await file('open', { path, handle, write: false });
  const chunks = [];
  for (;;) {
    const chunk = await file('read', { handle });
    if (!chunk) break;
    chunks.push(Buffer.from(chunk, 'base64'));
  }
  await file('close', { handle });
  assert.deepEqual(Buffer.concat(chunks), data);
  await file('delete', { path, directory: false });
  assert.equal(await file('stat', { path }), null);
});
