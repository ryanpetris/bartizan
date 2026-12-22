import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { loadCatalog, parseConfiguration, resolveSpec } from '../src/core/config';
import { writeProfiles } from './config-fixture';

function directory(t: TestContext, version = 2) {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-migration-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'config.yaml'), `version: ${version}\n`);
  return root;
}

function publicKey(root: string) {
  const key = join(root, 'key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  return readFileSync(key + '.pub', 'utf8').trim();
}

test('startup renames v3 host keys to trust and preserves profile overrides and inheritance', async t => {
  const root = directory(t, 3);
  const pinned = [publicKey(root)];
  const settings = 'terminal: {scrollback: 1200}\n';
  const inherited = 'name: Inherited\n';
  writeFileSync(join(root, 'settings.yaml'), settings);
  writeProfiles(root, {
    inherited,
    custom: stringify({ tags: ['work'], host_keys: { pinned, on_unknown: 'ignore' } }),
    reset: 'host_keys: {pinned: [], on_unknown: null}',
  }, stringify({ port: 2222, host_keys: { on_unknown: 'reject', pinned } }));

  await assert.rejects(loadCatalog(root), /unsupported version/);
  const catalog = await loadCatalog(root, { startup: true });
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 4\n');
  assert.equal(readFileSync(join(root, 'settings.yaml'), 'utf8'), settings);
  assert.equal(readFileSync(join(root, 'profiles/inherited.yaml'), 'utf8'), inherited);
  assert.deepEqual(parseConfiguration(join(root, 'defaults.yaml')), { port: 2222, trust: { on_unknown: 'reject', pinned } });
  const custom = join(root, 'profiles/custom.yaml');
  assert.deepEqual(parseConfiguration(custom), { tags: ['work'], trust: { pinned, on_unknown: 'ignore' } });
  assert.ok(readFileSync(custom, 'utf8').includes(pinned[0]));
  assert.deepEqual(parseConfiguration(join(root, 'profiles/reset.yaml')), { trust: { pinned: [], on_unknown: null } });
  assert.deepEqual(resolveSpec(catalog, 'inherited', { host: 'example.invalid' }).trust, { on_unknown: 'reject', pinned });
  assert.deepEqual(await loadCatalog(root), catalog);
});

test('v3 migration discards ignored trust fields in defaults and profiles', async t => {
  const root = directory(t, 3);
  writeProfiles(root, {
    inherited: 'trust: {pinned: [], on_unknown: ignore}',
    custom: 'host_keys: {on_unknown: reject}\ntrust: {on_unknown: ignore}',
  }, 'trust: {on_unknown: ignore}');
  const catalog = await loadCatalog(root, { startup: true });
  assert.deepEqual(catalog.defaults, {});
  assert.deepEqual(resolveSpec(catalog, 'inherited', { host: 'example.invalid' }).trust, { on_unknown: 'ask' });
  assert.deepEqual(resolveSpec(catalog, 'custom', { host: 'example.invalid' }).trust, { on_unknown: 'reject' });
});

test('invalid settings do not block a v3 upgrade', async t => {
  const root = directory(t, 3);
  writeFileSync(join(root, 'settings.yaml'), 'terminal: {font_size: 40}');
  const errors: string[] = [];
  await loadCatalog(root, { startup: true, onError: message => errors.push(message) });
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 4\n');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /settings\.yaml/);
});

test('an invalid v3 pin stops migration before any file changes', async t => {
  const root = directory(t, 3);
  const defaults = 'host_keys: {on_unknown: reject}';
  const invalid = 'host_keys: {pinned: [invalid]}';
  writeProfiles(root, { invalid }, defaults);
  await assert.rejects(loadCatalog(root, { startup: true }), /invalid\.yaml: Invalid configuration/);
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 3\n');
  assert.equal(readFileSync(join(root, 'defaults.yaml'), 'utf8'), defaults);
  assert.equal(readFileSync(join(root, 'profiles/invalid.yaml'), 'utf8'), invalid);
});

test('startup converts v2 files in place and preserves effective settings, paths, credentials, and pins', async t => {
  const root = directory(t);
  const pinned = [publicKey(root)];
  const profile = join(root, 'profiles/work.yaml');
  writeProfiles(root, {
    work: '# comment\ntags: [work]\nfuture: true\nauth: {agent: none, password: {source: prompt}}\n',
    custom: 'label: Custom\nhost: other.invalid\nusername: other\nhost_keys: {policy: off, public_keys: []}\nterminal: {font_size: 19}',
  }, stringify({
    host: 'example.invalid', username: 'deploy', port: 2222, label: 'Shared',
    auth: { agent: 'SSH_AUTH_SOCK', identity_files: ['keys/work'], password: { source: 'literal', value: 'private' }, passphrase: { source: 'file', path: 'secret' } },
    host_keys: { policy: 'strict', public_keys: pinned }, ssh: { Compression: true },
    terminal: { font: 'Terminal', font_size: 16, scrollback: 0, webgl: false }, remote_sessions: false,
  }));
  chmodSync(profile, 0o640);
  const alias = join(root, 'profiles/alias.yaml');
  symlinkSync('work.yaml', alias);
  writeFileSync(join(root, 'settings.yaml'), stringify({
    theme: 'tabs', interfaceFont: '', appearance: 'light', alwaysShowFocusOutlines: true,
    terminalAppearance: 'match', terminalFontSize: 11, terminalWebgl: true, terminalFont: 'Mono', terminalLigatures: false, remoteSessionIntegration: true,
  }));
  await assert.rejects(loadCatalog(root), /unsupported version/);
  const catalog = await loadCatalog(root, { startup: true });
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 4\n');
  assert.ok(readFileSync(join(root, 'defaults.yaml'), 'utf8').includes(pinned[0]));
  assert.deepEqual(parseConfiguration(join(root, 'defaults.yaml')), {
    user: 'deploy', port: 2222,
    auth: { agent: true, key_files: ['keys/work'], password: { literal: 'private' }, passphrase: { file: 'secret' } },
    trust: { on_unknown: 'reject', pinned }, ssh: { Compression: true },
  });
  assert.deepEqual(catalog.settings, {
    ui: { theme: 'tabs', font: '', color_mode: 'light', focus_outlines: 'always' },
    terminal: { color_mode: 'match', font_size: 16, scrollback: 0, webgl: false, font: 'Terminal', ligatures: false },
    remote_sessions: false,
  });
  assert.deepEqual(parseConfiguration(profile), { name: 'Shared', host: 'example.invalid', tags: ['work'], auth: { agent: false, password: 'prompt' } });
  assert.doesNotMatch(readFileSync(profile, 'utf8'), /comment/);
  assert.equal(statSync(profile).mode & 0o777, 0o640);
  assert.ok(lstatSync(alias).isSymbolicLink());
  const work = resolveSpec(catalog, 'alias', {});
  assert.deepEqual(work.trust, { on_unknown: 'reject', pinned });
  assert.deepEqual(work.auth?.passphrase, { file: join(root, 'secret') });
  const custom = resolveSpec(catalog, 'custom', {});
  assert.deepEqual(custom.trust, { on_unknown: 'ignore', pinned: [] });
  assert.deepEqual([custom.name, custom.host, custom.user, custom.terminal?.font_size], ['Custom', 'other.invalid', 'other', 19]);
  assert.deepEqual(await loadCatalog(root, { startup: true }), catalog);
});

test('migration creates settings only when needed and leaves a bare directory bare', async t => {
  const root = directory(t);
  writeFileSync(join(root, 'defaults.yaml'), 'remote_sessions: false\n');
  await loadCatalog(root, { startup: true });
  assert.deepEqual(parseConfiguration(join(root, 'settings.yaml')), { remote_sessions: false });
  const bare = directory(t);
  await loadCatalog(bare, { startup: true });
  for (const path of ['settings.yaml', 'defaults.yaml', 'profiles']) assert.equal(existsSync(join(bare, path)), false);
});

test('an invalid v2 profile stops startup before any file changes and keeps credentials out of diagnostics', async t => {
  const root = directory(t);
  const invalid = 'auth: {password: {source: literal, value: [private]}}';
  writeProfiles(root, { first: 'label: First', invalid }, 'username: test\nremote_sessions: false');
  await assert.rejects(loadCatalog(root, { startup: true }), error =>
    error instanceof Error && /invalid\.yaml/.test(error.message) && !error.message.includes('private'));
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 2\n');
  assert.equal(readFileSync(join(root, 'defaults.yaml'), 'utf8'), 'username: test\nremote_sessions: false');
  assert.equal(readFileSync(join(root, 'profiles/first.yaml'), 'utf8'), 'label: First');
  assert.equal(readFileSync(join(root, 'profiles/invalid.yaml'), 'utf8'), invalid);
  assert.equal(existsSync(join(root, 'settings.yaml')), false);
});

test('a failed profile write restores prior files and removes newly created settings', { skip: process.getuid?.() === 0 }, async t => {
  const root = directory(t);
  const defaults = '# Shared\nusername: deploy\nremote_sessions: false\n';
  writeProfiles(root, { work: 'label: Work' }, defaults);
  const profiles = join(root, 'profiles');
  chmodSync(profiles, 0o500);
  try {
    await assert.rejects(loadCatalog(root, { startup: true }), { code: 'EACCES' });
    assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 2\n');
    assert.equal(readFileSync(join(root, 'defaults.yaml'), 'utf8'), defaults);
    assert.equal(readFileSync(join(profiles, 'work.yaml'), 'utf8'), 'label: Work');
    assert.equal(existsSync(join(root, 'settings.yaml')), false);
  } finally { chmodSync(profiles, 0o700); }
});
