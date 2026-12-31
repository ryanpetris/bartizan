import { saveHostKey } from '../src/core/profiles';
import { writeProfiles } from './config-fixture';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyMaterial } from '../src/core/host-keys';
import { loadCatalog, resolveSpec, specSchema } from '../src/core/config';

function createKey(file: string, algorithm = 'ed25519') {
  execFileSync('ssh-keygen', ['-q', '-t', algorithm, '-N', '', '-f', file]);
  return keyMaterial(readFileSync(file + '.pub', 'utf8'));
}

test('Validate plain public keys independently of comments', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-public-keys-'));
  t.after(() => rmSync(root, { recursive: true }));
  const valid = async (key: string) => (await specSchema.safeParseAsync({ trust: { pinned: [key] } })).success;
  for (const algorithm of ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256']) {
    if (algorithm.startsWith('sk-')) continue; // Requires a hardware authenticator.
    const file = join(root, algorithm);
    const key = createKey(file, algorithm === 'ssh-ed25519' ? 'ed25519' : algorithm === 'ssh-rsa' ? 'rsa' : 'ecdsa');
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

test('learning a public key updates only the selected profile and preserves inherited settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-pin-'));
  t.after(() => rmSync(root, { recursive: true }));
  const source = '# Profile\nhost: example.invalid\n';
  const key = createKey(join(root, 'host'));
  writeProfiles(root, { first: source, second: source }, 'trust:\n  on_unknown: "accept-new"');
  const catalog = await loadCatalog(root);
  const spec = resolveSpec(catalog, 'first', {});
  const updated = await saveHostKey(catalog, 'first', spec, key);
  assert.ok(readFileSync(join(root, 'profiles/first.yaml'), 'utf8').includes(key));
  assert.deepEqual(updated, await loadCatalog(root));
  assert.deepEqual(resolveSpec(updated, 'first', {}).trust, { on_unknown: 'accept-new', pinned: [key] });
  assert.deepEqual(resolveSpec(updated, 'second', {}).trust, { on_unknown: 'accept-new' });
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
  for (const contents of [host + 'port: 2222', 'host: other.invalid', host + 'trust:\n  on_unknown: "reject"', host + `trust:\n  pinned: ["${key}"]`]) {
    writeFileSync(file, contents);
    await assert.rejects(saveHostKey(catalog, 'example', spec, key), /changed/);
    assert.equal(readFileSync(file, 'utf8'), contents);
  }
  writeFileSync(file, host);
  writeFileSync(join(root, 'defaults.yaml'), 'port: 2222');
  await assert.rejects(saveHostKey(await loadCatalog(root), 'example', spec, key), /changed/);
  writeFileSync(join(root, 'defaults.yaml'), 'invalid: [');
  const saved = await saveHostKey(catalog, 'example', spec, key);
  assert.deepEqual(resolveSpec(saved, 'example', {}).trust?.pinned, [key]);
});
