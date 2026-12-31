import assert from 'node:assert/strict';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, symlink, unlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { require } from 'tsx/cjs/api';
import { publicKeyOf, startSshd, waitFor, withDirectory, writeConfig } from './lib/harness.mjs';

const { Core } = require('../../src/main/core.ts', import.meta.url);
const capabilities = { embeddedBrowser: true, localFiles: true, externalBrowser: true, vnc: true };

async function start(root, profiles) {
  const config = await writeConfig(root, profiles, { remote_sessions: false });
  let state;
  const output = new Map();
  const core = await Core.start(config, capabilities, event => {
    if (event.type === 'state') state = event.state;
    if (event.type === 'data') output.set(event.id, (output.get(event.id) ?? '') + event.data);
  });
  const request = core.request.bind(core);
  const waitState = (check, label) => waitFor(() => check(state), label);
  const connection = id => state.connections.find(entry => entry.id === id);
  const challenge = id => state.challenges.find(entry => entry.connectionId === id);
  async function connect(profileId, answer) {
    const id = await request('connect', [{ profileId }]);
    while (connection(id)?.status === 'connecting') {
      await waitState(() => challenge(id) || connection(id).status !== 'connecting', 'SSH authentication');
      const prompt = challenge(id);
      if (prompt) await request('answer', [prompt.id, answer(prompt)]);
    }
    return connection(id);
  }
  return { core, request, waitState, connect, output };
}

await withDirectory('backend', async (root, cleanup) => {
  const passphrase = randomBytes(12).toString('hex');
  const server = await startSshd(root, { passphrase, config: 'AuthenticationMethods publickey,publickey\nSubsystem sftp internal-sftp\n' });
  cleanup(server.stop);
  const second = join(root, 'second');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', second]);
  await appendFile(server.identity + '.pub', await readFile(second + '.pub'));
  const profile = {
    host: server.host, port: server.port, user: userInfo().username,
    auth: { method: 'key', key_files: [server.identity, second], agent: false },
    trust: { on_unknown: 'ask' },
  };
  const { core, request, waitState, connect, output } = await start(root, {
    first: { ...profile, tabs: { run: { type: 'terminal', command: 'printf hello; exit 7' } }, default_tab: 'run' },
    second: {
      ...profile, auth: { ...profile.auth, passphrase: { literal: passphrase } },
      trust: { on_unknown: 'reject', pinned: [publicKeyOf(server.hostKey)] },
      tabs: { run: { type: 'terminal', command: 'printf ready; read line; printf "received %s" "$line"' } }, default_tab: 'run',
    },
  });
  cleanup(() => core.close());
  await request('attach');
  const prompts = [];
  const first = await connect('first', challenge => {
    prompts.push(challenge.hostKey?.publicKey ?? challenge.secret);
    return challenge.hostKey ? 'once' : passphrase;
  });
  assert.deepEqual(prompts, [publicKeyOf(server.hostKey), 'passphrase']);
  assert.equal(first.status, 'connected', first.failure);
  const terminal = (id, status) => waitState(state => state.terminals.find(tab => tab.connectionId === id && tab.status === status), `terminal ${status}`);
  const command = await terminal(first.id, 'closed');
  assert.equal(command.exitCode, 7);
  assert.match(output.get(command.id), /hello/);
  await request('acknowledge', [command.id, output.get(command.id).length]);

  const tcp = createServer(socket => socket.once('data', data => socket.end(Buffer.concat([Buffer.from('bytes'), data]))));
  tcp.listen(0, server.host);
  cleanup(() => tcp.close());
  await once(tcp, 'listening');
  const id = await request('new-vnc', [first.id, { host: server.host, port: tcp.address().port }]);
  const vnc = await waitState(state => state.vncs.find(tab => tab.id === id && tab.status === 'connected'), 'VNC channel');
  const args = [first.id, id, vnc.attempt];
  const read = request('read-vnc', args);

  // The first connection's pending read leaves the second connection free to start and accept input.
  const other = await connect('second', challenge => assert.fail(challenge.prompt));
  assert.equal(other.status, 'connected', other.failure);
  assert.notEqual(first.id, other.id);
  const tab = await terminal(other.id, 'connected');
  await waitFor(() => output.get(tab.id)?.includes('ready'), 'terminal ready for input');
  const text = 'ordered \u00e9\u6c34';
  const attempts = await Promise.all([...text, '\r'].map(key => request('input', [tab.id, key, tab.attempt])));
  assert.ok(attempts.every(id => id === tab.attempt));
  await terminal(other.id, 'closed');
  assert.ok(output.get(tab.id).includes('received ' + text), output.get(tab.id));
  const proxy = () => createConnection(other.proxyPort, '127.0.0.1');
  const socket = proxy();
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual((await once(socket, 'data'))[0], Buffer.from([5, 0]));
  const closed = once(socket, 'close');
  await request('disconnect', [other.id]);
  await closed;
  await once(proxy(), 'close');
  await request('reconnect', [other.id]);
  const reconnected = await waitState(state => state.connections.find(c => c.id === other.id && c.status === 'connected'), 'SSH reconnect');
  assert.equal(reconnected.proxyPort, other.proxyPort);
  const fresh = proxy();
  fresh.write(Buffer.from([5, 1, 0]));
  assert.deepEqual((await once(fresh, 'data'))[0], Buffer.from([5, 0]));
  fresh.destroy();
  await request('disconnect', [other.id]);

  const bytes = Buffer.from([255]);
  await request('write-vnc', args, bytes);
  const received = [];
  for (let chunk = await read; chunk !== null; chunk = await request('read-vnc', args)) received.push(chunk);
  assert.deepEqual(Buffer.concat(received), Buffer.concat([Buffer.from('bytes'), bytes]));
  await waitState(state => state.vncs.find(tab => tab.id === id && tab.status === 'closed'), 'VNC EOF');

  const file = (action, options) => request('file', [first.fileSession, { action, ...options }]);
  const path = join(root, 'sample');
  const data = randomBytes(120000);
  const writer = await file('open', { path, write: true });
  await file('write', { handle: writer, data });
  await file('close', { handle: writer, commit: true });
  assert.equal((await file('stat', { path })).mode, 0o600);
  assert.deepEqual(await readFile(path), data);
  const { entries } = await file('list', { path: root });
  assert.equal(entries.find(entry => entry.name === 'sample').size, data.length);
  const handle = await file('open', { path, write: false });
  const chunks = [];
  for (;;) {
    const chunk = await file('read', { handle });
    if (!chunk.length) break;
    chunks.push(chunk);
  }
  await file('close', { handle });
  assert.deepEqual(Buffer.concat(chunks), data);
  const target = join(root, 'target');
  await mkdir(target);
  await mkdir(join(root, 'tree', 'nested'), { recursive: true });
  await symlink(root, join(root, 'tree', 'nested', 'link'));
  await file('move', { path: root, names: ['sample', 'tree'], to: target });
  assert.equal(await file('stat', { path }), null);
  assert.deepEqual(await readFile(join(target, 'sample')), data);
  assert.equal((await file('stat', { path: join(target, 'tree/nested/link') })).kind, 'link');
  await file('delete', { path: target, names: ['tree', 'sample'] });
  assert.deepEqual((await file('list', { path: target })).entries, []);
  await request('detach');
});

await withDirectory('identities', async (root, cleanup) => {
  const server = await startSshd(root, { config: 'MaxAuthTries 2\n' });
  cleanup(server.stop);
  const directory = join(root, '.ssh');
  await mkdir(directory);
  const passphrase = randomBytes(12).toString('hex');
  function generate(type, name, ...options) {
    const path = join(directory, name);
    execFileSync('ssh-keygen', ['-q', '-t', type, ...options, '-N', passphrase, '-f', path]);
    return path;
  }
  async function authorize(path) {
    await appendFile(server.identity + '.pub', await readFile(path + '.pub'));
    return ['ready', 'Passphrase for ' + path];
  }

  const home = process.env.HOME;
  process.env.HOME = root;
  cleanup(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  async function login(method, keys, agent = false) {
    const { core, connect } = await start(root, {
      login: {
        host: server.host, port: server.port, user: userInfo().username,
        auth: { method, key_files: keys, agent },
        trust: { on_unknown: 'reject', pinned: [publicKeyOf(server.hostKey)] },
      },
    });
    const prompts = [];
    try {
      const connection = await connect('login', challenge => {
        assert.equal(challenge.secret, 'passphrase');
        prompts.push(challenge.prompt);
        return passphrase;
      });
      return [connection.status === 'connected' ? 'ready' : connection.failure, ...prompts];
    } finally { await core.close(); }
  }

  const rsa = generate('rsa', 'id_rsa', '-m', 'PEM');
  assert.deepEqual(await login('auto', []), ['Authentication failed']);
  const agent = join(root, 'agent');
  const agentProcess = spawn('ssh-agent', ['-D', '-a', agent]);
  cleanup(() => agentProcess.kill());
  await once(agentProcess.stdout, 'data');
  const add = path => execFileSync('ssh-add', ['-q', path], { env: { ...process.env, SSH_AUTH_SOCK: agent } });
  const other = join(directory, 'id_ecdsa');
  execFileSync('ssh-keygen', ['-q', '-t', 'ecdsa', '-N', '', '-f', other]);
  add(other);
  // A rejected agent key also on disk must not exhaust the server's two attempts.
  const accepted = await authorize(rsa);
  assert.deepEqual(await login('auto', [], agent), accepted);
  assert.deepEqual(await login('agent', [], agent), ['Authentication failed']);
  await unlink(rsa + '.pub');
  assert.deepEqual(await login('auto', []), accepted);

  const ed25519 = await authorize(generate('ed25519', 'id_ed25519'));
  assert.deepEqual(await login('auto', []), ed25519);
  if (execFileSync('ssh', ['-Q', 'key'], { encoding: 'utf8' }).split('\n').includes('ssh-mldsa44-ed25519')) {
    const key = generate('mldsa44-ed25519', 'id_mldsa44_ed25519');
    assert.deepEqual(await login('auto', []), ed25519);
    const discovered = await authorize(key);
    assert.deepEqual(await login('auto', []), discovered);
  }
  add(server.identity);
  assert.deepEqual(await login('auto', [], agent), ['ready']);
  assert.deepEqual(await login('auto', [other], agent), ['Authentication failed']);
});
