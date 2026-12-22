import { saveHostKey } from '../src/core/profiles';
import { writeProfiles } from './config-fixture';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hostKeyEntry, keyMaterial, plainKeyTypes } from '../src/core/host-keys';
import { loadCatalog, resolveSpec, specSchema } from '../src/core/config';
import { sshArgs } from '../src/core/ssh';

function createKey(file: string, algorithm = 'ed25519') {
  execFileSync('ssh-keygen', ['-q', '-t', algorithm, '-N', '', '-f', file]);
  return keyMaterial(readFileSync(file + '.pub', 'utf8'));
}

test('the helper supplies configured keys for ordering and accepts only matching plain keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-pins-'));
  t.after(() => rmSync(root, { recursive: true }));
  const types = await plainKeyTypes();
  const first = createKey(join(root, 'first')), second = createKey(join(root, 'second'), 'ecdsa');
  const pins = [first, second];
  const args = ['HOSTNAME', ...second.split(' ')];
  assert.equal(hostKeyEntry(pins, ['ORDER', 'NONE', 'NONE'], types), `* ${first}\n* ${second}\n`);
  assert.equal(hostKeyEntry([], ['ORDER', 'NONE', 'NONE'], types), '');
  assert.equal(hostKeyEntry(pins, args, types), `* ${second}\n`);
  assert.equal(hostKeyEntry([], args, types), `* ${second}\n`);
  assert.throws(() => hostKeyEntry([first], args, types), /does not match/);
  for (const invalid of [args.slice(0, 2), ['HOSTNAME', 'ssh-ed25519', 'b*d!'], ['OTHER', ...args.slice(1)]])
    assert.throws(() => hostKeyEntry([], invalid, types));
  const failed = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/main/host-key-helper.ts'), ...args], {
    env: { ...process.env, BARTIZAN_HOST_KEY_PINS: JSON.stringify({ pins: [first], types }) }, encoding: 'utf8',
  });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /does not match/);
});

test('OpenSSH validates plain public keys independently of comments', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-public-keys-'));
  t.after(() => rmSync(root, { recursive: true }));
  const valid = async (key: string) => (await specSchema.safeParseAsync({ host_keys: { pinned: [key] } })).success;
  for (const algorithm of await plainKeyTypes()) {
    if (algorithm.startsWith('sk-')) continue; // Requires a hardware authenticator.
    const file = join(root, algorithm);
    const key = createKey(file, algorithm);
    const commented = '\t' + key.replace(' ', '\t') + ' another comment';
    assert.ok(await valid(commented));
    assert.equal(keyMaterial(commented), key);
    for (const invalid of [readFileSync(file, 'utf8'), key + '\n', 'host ' + key, key.slice(0, -4), key + 'AAAA', algorithm + ' bad'])
      assert.equal(await valid(invalid), false, algorithm);
  }
  const ca = join(root, 'ca');
  createKey(ca);
  execFileSync('ssh-keygen', ['-q', '-s', ca, '-I', 'test', '-h', join(root, 'ssh-ed25519.pub')]);
  assert.equal(await valid(readFileSync(join(root, 'ssh-ed25519-cert.pub'), 'utf8').trim()), false);
});

test('pins merge from defaults and override every host key policy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-pins-'));
  try {
    const key = createKey(join(directory, 'host'));
    writeProfiles(directory, { example: 'host: example.invalid' }, `host_keys:\n  pinned: ["${key}"]`);
    const catalog = await loadCatalog(directory);
    assert.deepEqual(resolveSpec(catalog, 'example', {}).host_keys?.pinned, [key]);
    assert.deepEqual(resolveSpec(catalog, 'example', { host_keys: { pinned: [] } }).host_keys?.pinned, []);
    for (const on_unknown of ['ask', 'reject', 'accept-new', 'ignore'] as const) {
      const args = sshArgs({ host: 'example.invalid', host_keys: { on_unknown, pinned: [key] } }, undefined, '/tmp/a space%/helper');
      const effective = execFileSync('ssh', ['-G', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.match(effective, /^stricthostkeychecking true$/m);
      assert.match(effective, /^userknownhostsfile none$/m);
      assert.match(effective, /^globalknownhostsfile none$/m);
      assert.match(effective, /^verifyhostkeydns false$/m);
      assert.doesNotMatch(effective, /^hostkeyalgorithms .*?-cert/m);
      assert.match(effective, /^knownhostscommand .*helper.*%I %t %K$/m);
    }
    assert.equal(sshArgs({ host: 'example.invalid', host_keys: { pinned: [] } }).some(arg => arg.startsWith('KnownHostsCommand=')), true);
  } finally { rmSync(directory, { recursive: true }); }
});

test('the pin helper accepts the installed plain key types and excludes certificates', async () => {
  const plain = await plainKeyTypes();
  for (const group of ['key-plain', 'key-cert']) {
    const types = execFileSync('ssh', ['-Q', group], { encoding: 'utf8' }).trim().split(/\s+/);
    for (const type of types) {
      const lookup = () => hostKeyEntry([], ['HOSTNAME', type, 'AAAA'], plain);
      if (group === 'key-plain') assert.equal(lookup(), `* ${type} AAAA\n`);
      else assert.throws(lookup, /plain public key/);
    }
  }
});

test('learning a public key updates only the selected profile and preserves inherited settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-pin-'));
  t.after(() => rmSync(root, { recursive: true }));
  const source = '# Profile\nhost: example.invalid\n';
  const key = createKey(join(root, 'host'));
  writeProfiles(root, { first: source, second: source }, 'host_keys:\n  on_unknown: "accept-new"');
  const catalog = await loadCatalog(root);
  const spec = resolveSpec(catalog, 'first', {});
  const updated = await saveHostKey(catalog, 'first', spec, key);
  assert.ok(readFileSync(join(root, 'profiles/first.yaml'), 'utf8').includes(key));
  assert.deepEqual(updated, await loadCatalog(root));
  assert.deepEqual(resolveSpec(updated, 'first', {}).host_keys, { on_unknown: 'accept-new', pinned: [key] });
  assert.deepEqual(resolveSpec(updated, 'second', {}).host_keys, { on_unknown: 'accept-new' });
  assert.equal(readFileSync(join(root, 'profiles/second.yaml'), 'utf8'), source);
});

test('pending trust cannot replace a new pin or follow a changed destination or policy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-pin-'));
  t.after(() => rmSync(root, { recursive: true }));
  const key = createKey(join(root, 'host'));
  const host = 'host: example.invalid\n';
  writeProfiles(root, { example: host });
  const catalog = await loadCatalog(root);
  const spec = resolveSpec(catalog, 'example', {});
  const file = join(root, 'profiles/example.yaml');
  for (const contents of [host + 'port: 2222', 'host: other.invalid', host + 'host_keys:\n  on_unknown: "reject"', host + `host_keys:\n  pinned: ["${key}"]`]) {
    writeFileSync(file, contents);
    await assert.rejects(saveHostKey(catalog, 'example', spec, key), /changed/);
    assert.equal(readFileSync(file, 'utf8'), contents);
  }
  writeFileSync(file, host);
  writeFileSync(join(root, 'defaults.yaml'), 'port: 2222');
  await assert.rejects(saveHostKey(await loadCatalog(root), 'example', spec, key), /changed/);
  writeFileSync(join(root, 'defaults.yaml'), 'invalid: [');
  const saved = await saveHostKey(catalog, 'example', spec, key);
  assert.deepEqual(resolveSpec(saved, 'example', {}).host_keys?.pinned, [key]);
});

test('more than 64 public keys validate once per key material across loads, previews, and SSH args', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-key-cache-'));
  try {
    const keys = Array.from({ length: 66 }, (_, index) => {
      const keyFile = join(directory, `host-${index}`);
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyFile]);
      return readFileSync(`${keyFile}.pub`, 'utf8').trim();
    });
    writeProfiles(directory, { example: 'host: example.invalid' });
    const bin = join(directory, 'bin'), count = join(directory, 'calls');
    mkdirSync(bin);
    const wrapper = join(bin, 'ssh-keygen');
    writeFileSync(wrapper, '#!/bin/sh\nprintf x >> "$COUNT_FILE"\nexec "$REAL_SSH_KEYGEN" "$@"\n');
    chmodSync(wrapper, 0o755);
    const script = `import { stringify } from 'yaml';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadCatalog, resolveSpec, specSchema } from './src/core/config.ts';
import { sshArgs } from './src/core/ssh.ts';
const keys = ${JSON.stringify(keys)};
const config = ${JSON.stringify(directory)};
const count = () => readFileSync(${JSON.stringify(count)}, 'utf8').length;
const exercise = async () => {
  writeFileSync(config + '/defaults.yaml', stringify({ host_keys: { pinned: [...keys.slice(0, 65), keys[0] + ' duplicate'] } }));
  const catalog = await loadCatalog(config);
  for (let i = 0; i < 3; i++) {
    const spec = resolveSpec(catalog, 'example', {});
    sshArgs(spec);
    await specSchema.parseAsync({ host_keys: { pinned: keys.slice(0, 65) } });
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
assert.equal((await specSchema.safeParseAsync({ host_keys: { pinned: ['ssh-ed25519 AAAA'] } })).success, false);
assert.equal((await specSchema.safeParseAsync({ host_keys: { pinned: ['ssh-ed25519 AAAA'] } })).success, false);
assert.equal(count(), 68);`;
    const real = execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: resolve('.'), env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COUNT_FILE: count, REAL_SSH_KEYGEN: real }, encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(directory, { recursive: true }); }
});
