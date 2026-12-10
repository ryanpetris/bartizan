import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Askpass, type Challenge } from '../src/main/askpass';

/** Waits for a challenge to be shown, failing rather than waiting for ever. */
const within = (shown: Promise<void>) =>
  Promise.race([shown, delay(5000, undefined, { ref: false }).then(() => { throw new Error('No challenge was shown'); })]);
function request(socketPath: string, token: string, prompt: string, hint = ''): Promise<{ value: string | null }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath); let data = '';
    socket.on('connect', () => socket.write(JSON.stringify({ token, prompt, hint }) + '\n'));
    socket.on('error', reject); socket.on('data', chunk => data += chunk);
    socket.on('end', () => { try { resolve(JSON.parse(data)); } catch { reject(new Error('No response')); } });
  });
}
test('askpass delivers a configured password once and keeps MFA and confirmation interactive', async () => {
  const prompts: Challenge[] = [];
  const broker = new Askpass(challenge => { prompts.push(challenge); broker.answer(challenge.id, 'interactive'); });
  await broker.start();
  try {
    const env = broker.register('connection', { auth: { method: 'password', password: { source: 'literal', value: 'secret' } } }, '', '');
    assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, "test@example.invalid's password:")).value, 'secret');
    assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, "test@example.invalid's password:")).value, 'interactive');
    assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, 'Verification code:')).value, 'interactive');
    assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, 'Accept key?', 'confirm')).value, 'interactive');
    assert.equal(prompts.at(-1)?.confirm, true);
    assert.equal(prompts.length, 3);
    await assert.rejects(request(env.BARTIZAN_SOCKET, 'wrong-token', 'Password:'));
  } finally { broker.close(); }
});

test('withdraws disconnected challenges and reports unreadable configured credentials', async () => {
  const prompts: Challenge[] = [], withdrawn: string[] = [], errors: { message: string; connectionId: string }[] = [];
  let notified = () => {};
  const prompted = () => new Promise<void>(resolve => { notified = resolve; });
  const broker = new Askpass(challenge => { prompts.push(challenge); notified(); }, id => withdrawn.push(id), (message, connectionId) => errors.push({ message, connectionId }));
  await broker.start();
  try {
    const env = broker.register('connection', { auth: { method: 'password', password: { source: 'file', path: '/nonexistent/bartizan-secret' } } }, '', '');
    let shown = prompted();
    const reply = request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, "test@example.invalid's password:");
    await within(shown);
    assert.equal(errors.length, 1); assert.equal(errors[0].connectionId, 'connection'); assert.equal(prompts.length, 1);
    assert.equal(broker.answer(prompts[0].id, 'manual'), 'connection');
    assert.equal((await reply).value, 'manual'); assert.deepEqual(withdrawn, [prompts[0].id]);
    shown = prompted();
    const pending = request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, 'Touch security key', 'none');
    const rejected = assert.rejects(pending);
    await within(shown);
    assert.equal(prompts[1].notification, true);
    broker.unregister('connection'); await rejected;
    assert.ok(withdrawn.includes(prompts[1].id));
  } finally { broker.close(); }
});

test('askpass times out idle sockets and withdraws accepted prompts on completion', { timeout: 5000 }, async t => {
  const events = new EventEmitter();
  const withdrawn: string[] = [];
  const broker = new Askpass(challenge => events.emit('shown', challenge), id => { withdrawn.push(id); events.emit('withdrawn', id); });
  t.after(() => broker.close());
  await broker.start();
  const env = broker.register('connection', {}, '', '');
  const accepted = () => once(broker['server'], 'connection');
  const idlePeer = accepted();
  const idle = connect(env.BARTIZAN_SOCKET);
  t.after(() => { idle.destroy(); });
  const idleClosed = once(idle, 'close');
  const [idleSocket] = await idlePeer;
  assert.equal(idleSocket.timeout, 120000);
  idleSocket.emit('timeout');
  await idleClosed;
  assert.deepEqual(broker.challenges, []);

  const pending = async () => {
    const peer = accepted();
    const shown = once(events, 'shown');
    const reply = request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, 'Verification code:');
    const [socket] = await peer;
    const [challenge] = await shown;
    assert.equal(socket.timeout, 0);
    return { challenge, reply };
  };
  for (const value of ['manual', null]) {
    const { challenge, reply } = await pending();
    assert.equal(broker.answer(challenge.id, value), 'connection');
    assert.deepEqual(await reply, { value });
    assert.deepEqual(broker.challenges, []);
    assert.equal(withdrawn.at(-1), challenge.id);
  }

  const shown = once(events, 'shown');
  const client = connect(env.BARTIZAN_SOCKET);
  t.after(() => { client.destroy(); });
  await once(client, 'connect');
  client.write(JSON.stringify({ token: env.BARTIZAN_TOKEN, prompt: 'Verification code:', hint: '' }) + '\n');
  const [disconnected] = await shown;
  const removed = once(events, 'withdrawn');
  client.destroy();
  assert.deepEqual(await removed, [disconnected.id]);
  assert.deepEqual(broker.challenges, []);

  const { challenge, reply } = await pending();
  broker.close();
  assert.deepEqual(await reply, { value: null });
  assert.deepEqual(broker.challenges, []);
  assert.equal(withdrawn.at(-1), challenge.id);
});

test('invalid interactive responses remain pending and fragmented prompts retain Unicode', async () => {
  const withdrawn: string[] = [];
  let prompt!: Challenge, notified!: () => void;
  const shown = new Promise<void>(resolve => { notified = resolve; });
  const broker = new Askpass(challenge => { prompt = challenge; notified(); }, id => withdrawn.push(id));
  await broker.start();
  const env = broker.register('connection', {}, '', '');
  const socket = connect(env.BARTIZAN_SOCKET);
  try {
    await once(socket, 'connect');
    const bytes = Buffer.from(JSON.stringify({ token: env.BARTIZAN_TOKEN, prompt: 'λ prompt:', hint: '' }) + '\n');
    const cut = bytes.indexOf(0xce) + 1;
    socket.write(bytes.subarray(0, cut));
    await new Promise(resolve => setTimeout(resolve, 30));
    socket.write(bytes.subarray(cut));
    await within(shown);
    assert.equal(prompt.prompt, 'λ prompt:');
    const response = 'λ'.repeat(511) + 'a';
    assert.throws(() => broker.answer(prompt.id, response + 'a'), /1023 UTF-8 bytes/);
    assert.throws(() => broker.answer(prompt.id, 'first\nsecond'), /single line/);
    assert.deepEqual(withdrawn, []);
    const data: Buffer[] = []; socket.on('data', chunk => data.push(Buffer.from(chunk)));
    const ended = once(socket, 'end');
    assert.equal(broker.answer(prompt.id, response), 'connection');
    await ended;
    assert.equal(JSON.parse(Buffer.concat(data).toString()).value, response);
    assert.deepEqual(withdrawn, [prompt.id]);
  } finally { socket.destroy(); broker.close(); }
});

test('askpass helper waits for an answer and decodes UTF-8 split across socket chunks', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bartizan-helper-'));
  let child: ReturnType<typeof fork> | undefined;
  const server = createServer(socket => socket.once('data', () => {
    child!.once('message', () => {
      const response = Buffer.from(JSON.stringify({ value: 'λ secret' }) + '\n');
      const cut = response.indexOf(0xce) + 1;
      socket.write(response.subarray(0, cut));
      setTimeout(() => socket.end(response.subarray(cut)), 30);
    });
    child!.send(130000);
  }));
  try {
    const path = join(directory, 'broker');
    await new Promise<void>(resolve => server.listen(path, resolve));
    const helper = fileURLToPath(new URL('../src/main/askpass-helper.ts', import.meta.url));
    const clock = 'data:text/javascript,' + encodeURIComponent(`
      import { mock } from 'node:test';
      mock.timers.enable({ apis: ['setTimeout'] });
      process.once('message', elapsed => {
        mock.timers.tick(elapsed);
        process.send('clock advanced');
        process.disconnect();
      });
    `);
    child = fork(helper, ['Password:'], { execArgv: ['--import', 'tsx', '--import', clock], silent: true, env: { ...process.env, BARTIZAN_SOCKET: path, BARTIZAN_TOKEN: 'test' } });
    let output = ''; child.stdout!.setEncoding('utf8').on('data', chunk => output += chunk);
    const [code] = await once(child, 'close', { signal: t.signal });
    assert.equal(code, 0); assert.equal(output, 'λ secret\n');
  } finally { child?.kill(); server.close(); await rm(directory, { recursive: true, force: true }); }
});


test('invalid configured credentials explain the format error without exposing values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bartizan-auth-errors-'));
  const path = join(directory, 'credential');
  const errors: string[] = [];
  const broker = new Askpass(challenge => broker.answer(challenge.id, 'manual'), undefined, message => errors.push(message));
  await broker.start();
  try {
    for (const [content, expected] of [[Buffer.from('hidden-credential'.repeat(100)), 'Credential must be at most 1023 UTF-8 bytes'], [Buffer.from([0xe4]), 'Configured credential is not valid UTF-8'], [Buffer.from('hidden\ncredential'), 'Credential must be a single line']] as const) {
      await writeFile(path, content);
      const env = broker.register('connection', { auth: { method: 'password', password: { source: 'file', path } } }, '', '');
      assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, "test@example.invalid's password:")).value, 'manual');
      assert.equal(errors.at(-1), expected);
      broker.unregister('connection');
    }
    await rm(path);
    for (const [password, expected] of [
      [{ source: 'file', path }, 'Credential file could not be read'],
      [{ source: 'file', path: '/dev/zero' }, 'Credential source must be a regular file'],
    ] as const) {
      const env = broker.register('connection', { auth: { method: 'password', password } }, '', '');
      assert.equal((await request(env.BARTIZAN_SOCKET, env.BARTIZAN_TOKEN, "test@example.invalid's password:")).value, 'manual');
      assert.equal(errors.at(-1), expected);
      broker.unregister('connection');
    }
    assert.ok(!JSON.stringify(errors).includes('hidden'));
  } finally { broker.close(); await rm(directory, { recursive: true, force: true }); }
});
