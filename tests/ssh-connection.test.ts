import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Askpass } from '../src/main/askpass';
import { SshConnection } from '../src/main/ssh-connection';

/** Runs an SshConnection against a stand-in `ssh` whose master runs `master`; checks succeed once the master runs `ready`. */
async function attempt(master: string, act: (connection: SshConnection) => Promise<void> = async () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-ssh-test-'));
  const path = process.env.PATH;
  writeFileSync(join(directory, 'ssh'), `#!/bin/sh
case " $* " in
  *" -G "*) exit 0;;
  *" -O "*) test -e "$4.ready"; exit;;
esac
socket=$4
ready() { touch "$socket" "$socket.ready"; }
${master}
`);
  chmodSync(join(directory, 'ssh'), 0o755);
  process.env.PATH = `${directory}:${path}`;
  const events = { diagnostics: '', failures: [] as { summary: string; diagnostic: string }[], closed: [] as (number | undefined)[], ready: false };
  try {
    const askpass = { register: () => ({}), unregister: () => {} } as unknown as Askpass;
    const connection = new SshConnection({ host: 'example.invalid', host_keys: { on_unknown: 'ignore' } }, 'c', undefined, askpass, join(directory, 'askpass.cjs'),
      () => { events.ready = true; }, (code, failure) => { events.closed.push(code); if (failure) events.failures.push(failure); }, text => { events.diagnostics += text; });
    await connection.start();
    await act(connection);
    await connection.ended;
    return { ...events, exitCode: connection.exitCode };
  } finally { process.env.PATH = path; rmSync(directory, { recursive: true, force: true }); }
}

test('startup waits for the socket before probing and requires a successful check', async t => {
  const check = t.mock.method(SshConnection.prototype, 'check');
  const waiting = await attempt('sleep 0.4; exit 255');
  assert.equal(check.mock.callCount(), 0);
  assert.equal(waiting.ready, false);
  const unavailable = await attempt('touch "$socket"; sleep 0.4; exit 255');
  assert.ok(check.mock.callCount() > 0);
  assert.equal(unavailable.ready, false);
});

test('master error output reaches terminals only until the connection is ready, and a failure reports what followed apart from refused channels', async () => {
  const result = await attempt('echo "Welcome banner" >&2; ready; sleep 1; echo "channel 3: open failed: connect failed" >&2; echo "Connection closed by remote host" >&2; exit 255');
  const silent = await attempt('ready; sleep 0.5; exit 0');
  assert.equal(result.ready, true);
  assert.equal(result.diagnostics, 'Welcome banner\n');
  assert.deepEqual(result.closed, [255]);
  assert.equal(result.exitCode, 255);
  assert.deepEqual(result.failures, [{ summary: 'Connection closed', diagnostic: 'Connection closed by remote host' }]);
  assert.deepEqual(silent.failures, [{ summary: 'SSH connection exited with code 0', diagnostic: 'SSH connection exited with code 0' }]);
});

test('an established failure keeps the last four lines of an uncommon SSH diagnostic without terminal escapes', async () => {
  const result = await attempt("ready; sleep 0.5; printf 'earlier\\nfirst\\nsecond\\nthird\\nchannel 2: open failed: connect failed\\n\\033[31mCorrupted MAC on input.\\033[0m\\n' >&2; exit 255");
  assert.equal(result.diagnostics, '');
  assert.deepEqual(result.failures, [{ summary: 'SSH connection exited with code 255', diagnostic: 'first\nsecond\nthird\nCorrupted MAC on input.' }]);
});

test('initial refusal keeps terminal stderr but reports only the bounded SSH reason', async () => {
  const line = 'ssh: connect to host example.invalid port 22: Connection refused';
  const result = await attempt(`echo "Private banner" >&2; echo "${line}" >&2; exit 255`);
  assert.equal(result.ready, false);
  assert.equal(result.diagnostics, `Private banner\n${line}\n`);
  assert.deepEqual(result.closed, [255]);
  assert.deepEqual(result.failures, [{ summary: 'Connection refused', diagnostic: 'Connection refused' }]);
});

test('initial SSH failures report recognized reasons without banners or connection details', async () => {
  const banner = 'Private banner mentioning Too many authentication failures';
  const cases = [
    ...['host key type', 'key exchange method', 'cipher'].map(kind => {
      const reason = `no matching ${kind} found`;
      return [`Unable to negotiate with example.invalid port 22: ${reason}. Their offer: custom-algorithm`, reason];
    }),
    ['Unable to negotiate with example.invalid port 22: no matching MAC found. Their offer: custom-algorithm', 'SSH negotiation failed'],
    ['Received disconnect from example.invalid port 22:2: Too many authentication failures\nDisconnected from example.invalid port 22', 'Too many authentication failures'],
    ['Bad owner or permissions on /private/config', 'Bad owner or permissions'],
    ['Load key "/private/identity": bad permissions\nuser@example.invalid: Permission denied (publickey).', 'bad permissions'],
    ['ssh: connect to host example.invalid port 22: Operation timed out', 'Operation timed out'],
    ['kex_exchange_identification: read: Operation timed out', 'Operation timed out'],
    ['Unrecognized failure', 'SSH connection exited with code 255'],
  ];
  for (const [line, reason] of cases) {
    const result = await attempt(`printf '%s\\n' '${banner}' '${line}' >&2; exit 255`);
    assert.deepEqual(result.failures, [{ summary: reason, diagnostic: reason }]);
  }
});

test('stopping the master records no exit code', async () => {
  const result = await attempt("trap 'exit 255' TERM; ready; while :; do sleep 0.05; done", async connection => {
    while (!connection.connected) await new Promise(resolve => setTimeout(resolve, 20));
    await connection.stop();
  });
  assert.deepEqual(result.closed, [undefined]);
  assert.equal(result.exitCode, undefined);
  assert.deepEqual(result.failures, []);
});
