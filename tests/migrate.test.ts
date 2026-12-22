import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { loadCatalog, parseConfiguration, resolveSpec } from '../src/core/config';
import { writeProfiles } from './config-fixture';

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-migration-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'config.yaml'), 'version: 2\n');
  return root;
}

test('startup converts v2 files in place and preserves effective settings, paths, credentials, and pins', async t => {
  const root = directory(t);
  const key = join(root, 'key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const pinned = [readFileSync(key + '.pub', 'utf8').trim()];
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
  assert.equal(readFileSync(join(root, 'config.yaml'), 'utf8'), 'version: 3\n');
  assert.ok(readFileSync(join(root, 'defaults.yaml'), 'utf8').includes(pinned[0]));
  assert.deepEqual(parseConfiguration(join(root, 'defaults.yaml')), {
    user: 'deploy', port: 2222,
    auth: { agent: true, key_files: ['keys/work'], password: { literal: 'private' }, passphrase: { file: 'secret' } },
    host_keys: { on_unknown: 'reject', pinned }, ssh: { Compression: true },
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
  assert.deepEqual(work.host_keys, { on_unknown: 'reject', pinned });
  assert.deepEqual(work.auth?.passphrase, { file: join(root, 'secret') });
  const custom = resolveSpec(catalog, 'custom', {});
  assert.deepEqual(custom.host_keys, { on_unknown: 'ignore', pinned: [] });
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
