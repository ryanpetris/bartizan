import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pinnedHostKey, publicKeyFingerprint, hostKeyPins, plainKeyTypes } from '../src/core/host-keys';
import { loadCatalog, resolveSpec, specSchema } from '../src/core/config';
import { sshArgs } from '../src/core/ssh';

const wrong = `SHA256:${'A'.repeat(43)}`;
test('pinned helper trusts only configured public keys and fails closed', async () => {
  const types = await plainKeyTypes();
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-pins-'));
  try {
    const file = join(directory, 'host');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]);
    const [type, key] = readFileSync(`${file}.pub`, 'utf8').split(' ');
    const fingerprint = execFileSync('ssh-keygen', ['-lf', `${file}.pub`, '-E', 'sha256'], { encoding: 'utf8' }).split(' ')[1];
    const other = join(directory, 'other');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', other]);
    const [otherType, otherKey] = readFileSync(`${other}.pub`, 'utf8').split(' ');
    const otherFingerprint = execFileSync('ssh-keygen', ['-lf', `${other}.pub`, '-E', 'sha256'], { encoding: 'utf8' }).split(' ')[1];
    const ca = join(directory, 'ca');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', ca]);
    execFileSync('ssh-keygen', ['-q', '-s', ca, '-I', 'test', '-h', '-n', 'example.invalid', `${file}.pub`]);
    const [certType, certKey] = readFileSync(`${file}-cert.pub`, 'utf8').split(' ');
    const certFingerprint = execFileSync('ssh-keygen', ['-lf', `${file}-cert.pub`, '-E', 'sha256'], { encoding: 'utf8' }).split(' ')[1];
    assert.equal(pinnedHostKey([wrong, fingerprint], ['HOSTNAME', type!, key!, fingerprint!], types), `* ${type} ${key}\n`);
    assert.equal(pinnedHostKey([fingerprint], ['ORDER', 'NONE', 'NONE', 'NONE'], types), '');
    assert.throws(() => pinnedHostKey([wrong], ['HOSTNAME', type!, key!, fingerprint!], types), /does not match/);
    assert.throws(() => pinnedHostKey([fingerprint], ['HOSTNAME', otherType!, otherKey!, otherFingerprint!], types), /does not match/);
    assert.throws(() => pinnedHostKey([fingerprint], ['HOSTNAME', certType!, certKey!, certFingerprint!], types));
    for (const args of [['HOSTNAME', type!, key!], ['HOSTNAME', type!, 'b*d!', fingerprint!], ['OTHER', type!, key!, fingerprint!]]) assert.throws(() => pinnedHostKey([fingerprint], args, types));
    const failed = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/main/host-key-helper.ts'), 'HOSTNAME', type!, key!, fingerprint!], { env: { ...process.env, BARTIZAN_HOST_KEY_PINS: JSON.stringify({ pins: [wrong], types }) }, encoding: 'utf8' });
    assert.equal(failed.status, 1); assert.equal(failed.stdout, ''); assert.match(failed.stderr, /does not match/);
  } finally { rmSync(directory, { recursive: true }); }
});

test('pins merge from defaults and override every permissive host trust policy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-pins-'));
  try {
    const file = join(directory, 'config.yaml');
    writeFileSync(file, `version: 1\ndefaults:\n  host_keys:\n    fingerprints: ["${wrong}"]\nprofiles:\n  example:\n    host: example.invalid\n`);
    const catalog = await loadCatalog(file);
    assert.deepEqual((await resolveSpec(catalog, 'example', {})).host_keys?.fingerprints, [wrong]);
    assert.deepEqual((await resolveSpec(catalog, 'example', { host_keys: { fingerprints: [] } })).host_keys?.fingerprints, []);
    for (const policy of ['ask', 'strict', 'accept-new', 'off'] as const) {
      const args = sshArgs({ host: 'example.invalid', host_keys: { policy, fingerprints: [wrong] } }, '/tmp/trust', undefined, '/tmp/a space%/helper');
      const effective = execFileSync('ssh', ['-G', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.match(effective, /^stricthostkeychecking true$/m);
      assert.match(effective, /^userknownhostsfile none$/m);
      assert.match(effective, /^globalknownhostsfile none$/m);
      assert.match(effective, /^verifyhostkeydns false$/m);
      assert.match(effective, /^knownhostscommand .*helper.*%I %t %K %f$/m);
    }
    assert.equal(sshArgs({ host: 'example.invalid', host_keys: { fingerprints: [] } }, '/tmp/trust').some(arg => arg.startsWith('KnownHostsCommand=')), false);
    for (const fingerprint of ['SHA256:short', wrong + '=', wrong.slice(0, -1) + 'B', 'MD5:00', wrong + '\n']) assert.equal(specSchema.safeParse({ host_keys: { fingerprints: [fingerprint] } }).success, false);
  } finally { rmSync(directory, { recursive: true }); }
});

test('public key pins preserve SSH fingerprints across key types and reject malformed keys', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-public-pins-'));
  try {
    // Security key generation needs a hardware authenticator.
    const types = await plainKeyTypes();
    for (const algorithm of types.filter(type => !type.startsWith('sk-'))) {
      const file = join(directory, algorithm);
      execFileSync('ssh-keygen', ['-q', '-t', algorithm, '-N', '', '-f', file]);
      const publicKey = readFileSync(`${file}.pub`, 'utf8').trim();
      const [type, encoded] = publicKey.split(' ');
      const fingerprint = execFileSync('ssh-keygen', ['-lf', `${file}.pub`, '-E', 'sha256'], { encoding: 'utf8' }).split(' ')[1]!;
      assert.equal(await publicKeyFingerprint(publicKey), fingerprint);
      assert.equal(await publicKeyFingerprint(`\t${type}\t${encoded} another comment `), fingerprint);
      const pins = await hostKeyPins({ fingerprints: [wrong, fingerprint], public_keys: [publicKey] });
      assert.deepEqual(pins, [wrong, fingerprint]);
      assert.equal(pinnedHostKey(pins, ['HOSTNAME', type!, encoded!, fingerprint], types), `* ${type} ${encoded}\n`);
      for (const policy of ['ask', 'strict', 'accept-new', 'off'] as const) {
        assert.ok(sshArgs({ host: 'example.invalid', host_keys: { policy, public_keys: [publicKey] } }, '/tmp/trust').includes('StrictHostKeyChecking=yes'));
      }
      const raw = Buffer.from(encoded!, 'base64');
      const truncated = raw.subarray(0, raw.length - 1).toString('base64');
      const appended = Buffer.concat([raw, Buffer.from([0])]).toString('base64');
      const badLength = Buffer.from(raw); badLength.writeUInt32BE(0xffffffff, 0);
      for (const invalid of [readFileSync(file, 'utf8'), `${publicKey}\n`, `host ${publicKey}`, `${type}-cert-v01@openssh.com ${encoded}`, `${type} ${truncated}`, `${type} ${appended}`, `${type} ${badLength.toString('base64')}`, `ssh-unknown ${encoded}`, `${type} bad`]) {
        assert.equal((await specSchema.safeParseAsync({ host_keys: { public_keys: [invalid] } })).success, false, invalid.slice(0, 60));
      }
      const config = join(directory, 'config.yaml');
      writeFileSync(config, `version: 1\ndefaults:\n  host_keys:\n    fingerprints: ["${wrong}"]\n    public_keys: ["${publicKey}"]\nprofiles:\n  example:\n    host: example.invalid\n`);
      const catalog = await loadCatalog(config);
      assert.deepEqual(await hostKeyPins((await resolveSpec(catalog, 'example', {})).host_keys), [wrong, fingerprint]);
      assert.deepEqual(await hostKeyPins((await resolveSpec(catalog, 'example', { host_keys: { fingerprints: [] } })).host_keys), [fingerprint]);
      assert.deepEqual(await hostKeyPins((await resolveSpec(catalog, 'example', { host_keys: { public_keys: [] } })).host_keys), [wrong]);
      const cleared = await resolveSpec(catalog, 'example', { host_keys: { fingerprints: [], public_keys: [] } });
      assert.deepEqual(await hostKeyPins(cleared.host_keys), []);
      assert.equal(sshArgs(cleared, '/tmp/trust').some(arg => arg.startsWith('KnownHostsCommand=')), false);
    }
  } finally { rmSync(directory, { recursive: true }); }
});

test('more than 64 public keys validate once per key material across loads, previews, and SSH args', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-key-cache-'));
  try {
    const keys = Array.from({ length: 66 }, (_, index) => {
      const keyFile = join(directory, `host-${index}`);
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyFile]);
      return readFileSync(`${keyFile}.pub`, 'utf8').trim();
    });
    const config = join(directory, 'config.yaml');
    const bin = join(directory, 'bin'), count = join(directory, 'calls');
    mkdirSync(bin);
    const wrapper = join(bin, 'ssh-keygen');
    writeFileSync(wrapper, '#!/bin/sh\nprintf x >> "$COUNT_FILE"\nexec "$REAL_SSH_KEYGEN" "$@"\n');
    chmodSync(wrapper, 0o755);
    const script = `import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadCatalog, resolveSpec, specSchema } from './src/core/config.ts';
import { sshArgs } from './src/core/ssh.ts';
const keys = ${JSON.stringify(keys)};
const config = ${JSON.stringify(config)};
const count = () => readFileSync(${JSON.stringify(count)}, 'utf8').length;
const exercise = async () => {
  writeFileSync(config, JSON.stringify({ version: 1, defaults: { host_keys: { public_keys: [...keys.slice(0, 65), keys[0] + ' duplicate'] } }, profiles: { example: { host: 'example.invalid' } } }));
  const catalog = await loadCatalog(config);
  for (let i = 0; i < 3; i++) {
    const spec = await resolveSpec(catalog, 'example', {});
    sshArgs(spec, '/tmp/trust');
    await specSchema.parseAsync({ host_keys: { public_keys: keys.slice(0, 65) } });
  }
};
let yielded = false;
setImmediate(() => { yielded = true; });
await exercise();
assert.ok(yielded);
assert.equal(count(), 65);
await exercise();
assert.equal(count(), 65);
keys[0] = keys[65];
await exercise();
assert.equal(count(), 66);
keys[0] = keys[0].split(' ').slice(0, 2).join(' ') + ' edited comment';
await exercise();
assert.equal(count(), 66);
assert.equal((await specSchema.safeParseAsync({ host_keys: { public_keys: ['ssh-ed25519 AAAA'] } })).success, false);
assert.equal((await specSchema.safeParseAsync({ host_keys: { public_keys: ['ssh-ed25519 AAAA'] } })).success, false);
assert.equal(count(), 68);`;
    const real = execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: resolve('.'), env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COUNT_FILE: count, REAL_SSH_KEYGEN: real }, encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(directory, { recursive: true }); }
});

test('the pin helper accepts the installed plain key types and excludes certificates', async () => {
  const plain = await plainKeyTypes();
  for (const group of ['key-plain', 'key-cert']) {
    const types = execFileSync('ssh', ['-Q', group], { encoding: 'utf8' }).trim().split(/\s+/);
    for (const type of types) {
      const lookup = () => pinnedHostKey([wrong], ['HOSTNAME', type, 'AAAA', wrong], plain);
      if (group === 'key-plain') assert.equal(lookup(), `* ${type} AAAA\n`);
      else assert.throws(lookup, /plain public key/);
    }
  }
});
