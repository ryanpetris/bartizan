import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { SshChannel } from '../src/main/ssh-channel';
import { connectionFixture } from './connection-fixture';
import { TerminalController, flowLimits, maxPtyDimension } from '../src/main/terminal';
import { Sessions } from '../src/main/sessions';
import type { Challenges } from '../src/main/challenges';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sizes: number[][] = [];
  const { connection } = connectionFixture();
  const terminal = new TerminalController(connection, () => {});
  terminal.cols = 80; terminal.rows = 24;
  terminal.process = { resize: (cols: number, rows: number) => sizes.push([cols, rows]), close: () => {}, stdout: {}, stderr: { pause() {}, resume() {} }, stdin: {} } as unknown as SshChannel;
  return { terminal, sizes };
}

test('repainting changes rows while preserving the requested final geometry', t => {
  const { terminal, sizes } = fixture(t);
  terminal.resize(80, 24, true);
  assert.deepEqual(sizes, [[80, 23]]);
  assert.equal(terminal.rows, 24);
  t.mock.timers.tick(100);
  assert.deepEqual(sizes, [[80, 23], [80, 24]]);
});

test('repainting fits the native window size at both row extremes', t => {
  const { terminal, sizes } = fixture(t);
  terminal.resize(maxPtyDimension, 1, true);
  t.mock.timers.tick(100);
  terminal.resize(maxPtyDimension, maxPtyDimension, true);
  t.mock.timers.tick(100);
  assert.deepEqual(sizes, [[maxPtyDimension, 2], [maxPtyDimension, 1],
    [maxPtyDimension, maxPtyDimension - 1], [maxPtyDimension, maxPtyDimension]]);
});

test('terminal input reaches only its named PTY attempt', t => {
  const { terminal } = fixture(t);
  const writes: string[] = [];
  Object.assign(terminal.process!.stdin, { write: (data: string) => writes.push(data) });
  terminal.info.attempt = 'old';
  assert.equal(terminal.input('first'), 'old');
  terminal.info.attempt = 'current';
  assert.throws(() => terminal.input('stale', 'old'), /Terminal session is closed/);
  terminal.input('next', 'current');
  assert.deepEqual(writes, ['first', 'next']);
});

test('resizes during repaint coalesce to the latest geometry', t => {
  const { terminal, sizes } = fixture(t);
  terminal.resize(80, 24, true);
  terminal.resize(100, 30);
  terminal.resize(110, 35, true);
  t.mock.timers.tick(100);
  assert.deepEqual(sizes, [[80, 23], [110, 35]]);
});

test('closing a terminal cancels a pending repaint', t => {
  const { terminal, sizes } = fixture(t);
  terminal.resize(80, 24, true);
  terminal.close();
  t.mock.timers.tick(100);
  assert.deepEqual(sizes, [[80, 23]]);
});

test('only interrupted live terminals qualify for restoration', t => {
  const { terminal } = fixture(t);
  terminal.info.status = 'connecting';
  terminal.stop(true);
  assert.equal(terminal.reconnectOnConnect, false);
  terminal.info.status = 'connected';
  terminal.stop(true);
  assert.equal(terminal.reconnectOnConnect, true);
  terminal.stop(true);
  assert.equal(terminal.reconnectOnConnect, true);
  terminal.failure('Session is gone');
  terminal.stop(true);
  assert.equal(terminal.reconnectOnConnect, false);
  terminal.info.status = 'connected';
  terminal.stop(true);
  assert.equal(terminal.reconnectOnConnect, true);
});

test('reconnect errors append red terminal output without clearing history', () => {
  const { connection } = connectionFixture();
  const chunks: string[] = [];
  const terminal = new TerminalController(connection, (_id, chunk) => chunks.push(chunk));
  terminal.reconnectOnConnect = true;
  terminal.failure('Session not found');
  assert.equal(terminal.info.status, 'closed');
  assert.equal(terminal.info.failure, 'Session not found');
  assert.equal(terminal.reconnectOnConnect, false);
  assert.match(chunks.join(''), /\x1b\[31mSession not found\x1b\[0m\r\n$/);
  assert.doesNotMatch(chunks.join(''), /\x1b\[(?:2|3)J|\x1bc/);
});

test('output pauses while every client is behind and resumes once one catches up', t => {
  const { terminal } = fixture(t);
  const { configuration } = connectionFixture();
  const sessions = new Sessions({} as Challenges, () => {}, () => {}, () => {}, configuration);
  sessions.terminals.set(terminal.info.id, terminal);
  const calls: string[] = [];
  Object.assign(terminal.process!.stdout, { pause: () => calls.push('pause'), resume: () => calls.push('resume') });
  const { id } = terminal.info, { pause, resume } = flowLimits;
  sessions.sent(id, pause * 4);
  assert.deepEqual(calls, [], 'Output with no client attached is not held back');
  sessions.attach('a'); sessions.attach('b');
  sessions.sent(id, pause);
  assert.deepEqual(calls, []);
  sessions.sent(id, 1);
  assert.deepEqual(calls, ['pause']);
  sessions.processed('b', id, pause - resume);
  assert.deepEqual(calls, ['pause'], 'A client above the resume level keeps the terminal paused');
  sessions.processed('b', id, 1);
  assert.deepEqual(calls, ['pause', 'resume'], 'The fastest client paces the terminal');
  sessions.sent(id, pause);
  assert.deepEqual(calls, ['pause', 'resume', 'pause']);
  sessions.detach('b');
  assert.deepEqual(calls, ['pause', 'resume', 'pause']);
  assert.equal(sessions.behind('a', id, pause * 2), true);
  assert.equal(sessions.behind('b', id, 0), false);
  sessions.processed('a', id, pause * 10);
  sessions.processed('missing', id, pause);
  assert.deepEqual(calls, ['pause', 'resume', 'pause', 'resume'], 'Acknowledgements beyond what was sent count as caught up');
  sessions.sent(id, pause + 1);
  assert.deepEqual(calls.at(-1), 'pause');
  sessions.attach('a');
  assert.deepEqual(calls.at(-1), 'resume', 'A client that attaches again starts from nothing unprocessed');
  sessions.sent(id, pause + 1);
  sessions.detach('a');
  assert.deepEqual(calls.slice(-2), ['pause', 'resume'], 'A terminal with no clients left runs freely');
});

for (const interrupted of [false, true]) test('terminal drains paused output on ' + (interrupted ? 'transport loss' : 'exit'), async () => {
  const { SshChannel } = await import('../src/main/ssh-channel');
  const channel = new SshChannel(() => {});
  const { connection } = connectionFixture();
  const output: string[] = [];
  const terminal = new TerminalController(connection, (_, text) => output.push(text));
  terminal.start({ connected: true, open: () => channel } as unknown as import('../src/main/ssh-connection').SshConnection);
  channel.receive({ event: 'open' });
  terminal.unprocessed.set('client', flowLimits.pause + 1);
  terminal.pace();
  for (let i = 0; i < 30; ++i) channel.stdout.write('x'.repeat(4096));
  channel.stderr.write('diagnostic');
  assert.equal(output.length, 0);
  if (interrupted) terminal.stop(true);
  else channel.finish(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(output.join('').replace('diagnostic', ''), 'x'.repeat(30 * 4096));
  assert.ok(output.includes('diagnostic'));
  assert.equal(terminal.info.exitCode, interrupted ? undefined : 0);
});
