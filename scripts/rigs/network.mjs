// Signs in to an SSH server in a container and browses the container's network through it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch, waitFor, withDirectory, writeConfig } from './lib/harness.mjs';

const password = 'bartizan-test-password';
const sshFiles = [join(homedir(), '.ssh/config'), join(homedir(), '.ssh/known_hosts'), '/etc/ssh/ssh_config'];
const digest = path => readFile(path).then(data => createHash('sha256').update(data).digest('hex'), error => { if (error.code === 'ENOENT') return null; throw error; });
const originalSshFiles = await Promise.all(sshFiles.map(digest));

await withDirectory('network', async (directory, cleanup) => {
  for (const name of ['client', 'unauthorized']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, name)]);
  const container = execFileSync('docker', ['run', '--rm', '-d', '-p', '127.0.0.1::2222', '--add-host', 'bartizan.internal:127.0.0.1',
    '-v', `${directory}:/fixtures:ro`, 'bartizan-rig', 'sh', '/work/scripts/rigs/fixtures/remote.sh'], { encoding: 'utf8' }).trim();
  cleanup(() => execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' }));
  const inContainer = (...args) => execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const port = Number(execFileSync('docker', ['port', container, '2222'], { encoding: 'utf8' }).trim().split(':').at(-1));
  /** Waits until the server offers its current host key. */
  const serving = () => waitFor(() => {
    try { return inContainer('ssh-keyscan', '-T', '1', '-p', '2222', '127.0.0.1').includes(inContainer('cat', '/tmp/hostkey.pub').split(' ').slice(0, 2).join(' ')); }
    catch { return false; }
  }, 'the SSH server');
  await serving();

  const agentOutput = execFileSync('ssh-agent', ['-s'], { encoding: 'utf8' });
  const agentSocket = /SSH_AUTH_SOCK=([^;]+)/.exec(agentOutput)[1];
  cleanup(() => process.kill(Number(/SSH_AGENT_PID=(\d+)/.exec(agentOutput)[1])));
  execFileSync('ssh-add', [join(directory, 'client')], { env: { ...process.env, SSH_AUTH_SOCK: agentSocket }, stdio: 'ignore' });

  const literal = { literal: password };
  const automatic = { method: 'auto', agent: false, key_files: [join(directory, 'unauthorized')], password: literal };
  const host = '127.0.0.1';
  const config = await writeConfig(directory, {
    unchecked: { host, trust: { on_unknown: 'ignore' }, auth: automatic },
    fallback: { host, auth: { ...automatic, password: { literal: 'outdated' } } },
    retry: { host, auth: { method: 'password', password: { literal: 'outdated' } } },
    strict: { host, trust: { on_unknown: 'reject' }, auth: automatic },
    password: { host, auth: { method: 'password', password: literal } },
    agent: { host, auth: { method: 'agent' }, ssh: { forward_agent: true } },
    interactive: { host, auth: { method: 'keyboard-interactive' } },
    cancelled: { host, auth: { method: 'password' }, tabs: { task: { type: 'terminal', command: 'echo task; read line', reconnect: 'restart' } } },
  }, {}, { port, user: 'node', trust: { on_unknown: 'accept-new' } });
  const app = await launch(directory, config, { env: { SSH_AUTH_SOCK: agentSocket } }); cleanup(app.close);
  const { application, api, waitState, recordOutput, output, errors } = app;
  await recordOutput();
  const connect = profileId => api('connect', { profileId });
  const status = (id, value) => waitState(s => s.connections.find(connection => connection.id === id)?.status === value, `connection ${value}`);
  const challenge = async id => (await waitState(s => s.challenges.some(item => item.connectionId === id), 'a sign-in prompt')).challenges.find(item => item.connectionId === id);
  const terminalOutput = async id => output((await app.state()).terminals.find(terminal => terminal.connectionId === id).id);
  const rejected = async (id, ...messages) => {
    const state = await status(id, 'closed');
    assert.equal(state.connections.find(connection => connection.id === id).exitCode, 1);
    await waitFor(async () => { const text = await terminalOutput(id); return messages.every(message => text.includes(message)); }, messages.join(' and '));
  };

  const unchecked = await connect('unchecked');
  const uncheckedState = await status(unchecked, 'connected');
  assert.ok(!uncheckedState.challenges.some(item => item.connectionId === unchecked));
  assert.equal(uncheckedState.profiles.find(p => p.id === 'unchecked').spec.trust.pinned, undefined);
  await api('disconnect', unchecked);
  await rejected(await connect('strict'), 'Unknown host key');
  console.log('Automatic password authentication signs in without prompts, and an unchecked host key is not trusted later.');

  const fallback = await connect('fallback');
  const interactivePrompt = await challenge(fallback);
  assert.equal(interactivePrompt.secret, undefined);
  await api('answer', interactivePrompt.id, 'incorrect');
  const passwordPrompt = await challenge(fallback);
  assert.equal(passwordPrompt.secret, 'password');
  await api('answer', passwordPrompt.id, password);
  await status(fallback, 'connected');
  await api('disconnect', fallback);
  console.log('Automatic authentication tries the other offered method before repeating a prompt.');

  const retry = await connect('retry');
  const first = await challenge(retry);
  await api('answer', first.id, 'incorrect');
  const second = await challenge(retry);
  assert.notEqual(first.id, second.id);
  await api('answer', second.id, password);
  await status(retry, 'connected');
  await api('disconnect', retry);
  console.log('A rejected configured password and a mistyped password each prompt for a correction.');

  const connection = await connect('password');
  await status(connection, 'connected');
  console.log('Password authentication signs in.');

  const session = await api('newBrowser', connection);
  for (const url of ['http://localhost:8080/', 'http://bartizan.internal:8080/']) {
    await api('browser', session, 'new', undefined, url);
    await waitState(s => s.workspaces.find(workspace => workspace.id === session)?.tabs.some(tab => tab.url === url && tab.title === 'Remote container' && !tab.loading), url);
  }
  assert.equal(await application.evaluate(({ webContents }) => webContents.getAllWebContents().find(contents => contents.getURL() === 'http://bartizan.internal:8080/').executeJavaScript(`new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://bartizan.internal:8080/');
    socket.onmessage = event => { resolve(event.data); socket.close(); };
    socket.onerror = () => reject(new Error('WebSocket failed'));
  })`)), 'remote-websocket');
  console.log('Browsers reach the remote loopback, remote-only names and WebSockets.');

  const agent = await connect('agent');
  const terminals = [(await status(agent, 'connected')).terminals.find(terminal => terminal.connectionId === agent).id, await api('newTerminal', agent)];
  for (const terminal of terminals) {
    await api('input', terminal, 'ssh-add -L\n');
    await waitFor(async () => (await output(terminal)).includes('ssh-ed25519 '), 'the forwarded agent key');
  }
  console.log('Agent authentication signs in and forwards the agent to every terminal.');

  const interactive = await connect('interactive');
  await api('answer', (await challenge(interactive)).id, 'incorrect');
  await api('answer', (await challenge(interactive)).id, password);
  const signedIn = await status(interactive, 'connected');
  await api('closeTerminal', signedIn.terminals.find(t => t.connectionId === interactive).id);
  await api('disconnect', interactive);
  await api('reconnect', interactive);
  const prompt = await challenge(interactive);
  assert.equal((await app.state()).terminals.filter(t => t.connectionId === interactive).length, 0);
  assert.equal(await connect('interactive'), interactive);
  await api('answer', prompt.id, password);
  const resumed = await status(interactive, 'connected');
  assert.equal(resumed.terminals.filter(t => t.connectionId === interactive && t.status === 'connected').length, 1);
  const cancelled = await api('connect', { profileId: 'cancelled', tab: 'task' });
  await api('answer', (await challenge(cancelled)).id, null);
  await status(cancelled, 'closed');
  await api('reconnect', cancelled);
  await api('answer', (await challenge(cancelled)).id, password);
  const retried = await status(cancelled, 'connected');
  assert.ok(!retried.terminals.some(t => t.connectionId === cancelled));
  console.log('Keyboard-interactive authentication signs in, and cancelling a password prompt closes the connection.');

  const task = { profileId: 'cancelled', tab: 'task' };
  await api('connect', task);
  await waitFor(async () => (await terminalOutput(cancelled)).includes('task'), 'the saved command');
  await api('disconnect', cancelled);
  await api('connect', task);
  const pending = await challenge(cancelled);
  const draft = await api('profileDraft', task.profileId);
  await api('profileSave', { token: draft.token, values: { port: port === 2222 ? 2223 : 2222 }, reset: [], connect: false });
  await api('answer', pending.id, password);
  await status(cancelled, 'connected');
  await assert.rejects(api('connect', task), /destination changed/);
  assert.equal((await app.state()).terminals.find(t => t.connectionId === cancelled).status, 'closed');
  console.log('A queued saved command cannot restart on the previous destination after a profile edit.');

  await api('disconnect', connection);
  await api('removeConnection', connection);
  const saved = await digest(join(config, 'profiles/password.yaml'));
  inContainer('rm', '/tmp/hostkey', '/tmp/hostkey.pub');
  inContainer('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', '/tmp/hostkey');
  inContainer('sh', '-c', 'kill -HUP "$(cat /tmp/sshd.pid)"');
  await serving();
  await rejected(await connect('password'), 'Host key does not match any configured public key');
  assert.equal(await digest(join(config, 'profiles/password.yaml')), saved);
  assert.deepEqual(await Promise.all(sshFiles.map(digest)), originalSshFiles);
  assert.deepEqual(errors, []);
  console.log('A changed host key is rejected, and the system SSH configuration and trust files stay unchanged.');
});
