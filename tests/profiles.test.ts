import { writeProfiles } from './config-fixture';
import childProcess from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, statSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify as yaml } from 'yaml';
import { ensureConfiguration, loadCatalog, resolveSpec } from '../src/core/config';
import { profileDraft, prepareProfile, saveProfile, saveSettings, resolveDraft } from '../src/core/profiles';

const changes = { token: '00000000-0000-4000-8000-000000000000', values: {}, reset: [] };
test('edits preserve other profiles, defaults, comments, raw paths and secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  try {
    const file = join(dir, 'profiles/edited.yaml');
    const edited = { host: 'example.invalid', port: 22, tags: [' Team '], auth: { identity_files: ['keys/key'], password: { source: 'literal', value: 'secret' } } };
    const other = '# kept beside other\nhost: other.invalid\nusername: other\n';
    writeProfiles(dir, { edited: `# team profile\n${yaml(edited)}`, other }, 'port: 2222');
    chmodSync(file, 0o640);
    const catalog = await loadCatalog(dir), draft = await profileDraft(catalog, 'edited');
    const edit = { ...changes, values: { username: '' }, reset: ['port' as const] };
    const prepared = await prepareProfile(catalog, draft, edit);
    const resolved = resolveDraft(catalog, draft, edit);
    assert.equal(resolved.username, '');
    assert.equal(resolved.auth?.identity_files?.[0], join(dir, 'keys/key'));
    saveProfile(draft, prepared);
    const raw = parse(readFileSync(file, 'utf8'));
    assert.match(readFileSync(file, 'utf8'), /^# team profile\n/);
    assert.equal(readFileSync(join(dir, 'defaults.yaml'), 'utf8'), 'port: 2222');
    assert.equal(readFileSync(join(dir, 'profiles/other.yaml'), 'utf8'), other);
    assert.deepEqual(raw.auth, edited.auth);
    assert.deepEqual(raw.tags, edited.tags);
    assert.equal(Object.hasOwn(raw, 'port'), false);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(resolveSpec(await loadCatalog(dir), 'edited', {}).port, 2222);
    assert.equal(resolveSpec(await loadCatalog(dir), 'edited', {}).username, '');
    const next = await prepareProfile(prepared.catalog, draft, { ...changes, values: { auth: { password: { source: 'prompt' } } }, tags: [] });
    saveProfile(draft, next);
    assert.deepEqual(parse(readFileSync(file, 'utf8')).auth.password, { source: 'prompt' });
    if (process.getuid?.() !== 0) {
      const before = readFileSync(file, 'utf8');
      chmodSync(file, 0o400);
      const readOnly = await prepareProfile(next.catalog, draft, { ...changes, values: { label: 'Read only' } });
      assert.throws(() => saveProfile(draft, readOnly), /EACCES/);
      assert.equal(readFileSync(file, 'utf8'), before);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('new profiles can be incomplete, IDs stay unique, and source changes never get overwritten', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  try {
    ensureConfiguration(dir);
    const file = join(dir, 'profiles/new.yaml'), catalog = await loadCatalog(dir), draft = await profileDraft(catalog);
    await assert.rejects(prepareProfile(catalog, draft, changes), /Profile ID is required/);
    const prepared = await prepareProfile(catalog, draft, changes, 'new');
    assert.throws(() => resolveSpec(prepared.catalog, 'new', {}));
    saveProfile(draft, prepared);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const duplicate = await profileDraft(prepared.catalog);
    await assert.rejects(prepareProfile(prepared.catalog, duplicate, changes, 'new'), /already exists/);
    const second = await profileDraft(prepared.catalog);
    saveProfile(second, await prepareProfile(prepared.catalog, second, { ...changes, values: { label: 'Second' }, tags: ['team'] }, 'second'));
    assert.deepEqual((await loadCatalog(dir)).profiles.map(profile => [profile.id, profile.spec.label, profile.tags]), [['new', undefined, []], ['second', 'Second', ['team']]]);
    const editing = await profileDraft(await loadCatalog(dir), 'new');
    const edit = await prepareProfile(await loadCatalog(dir), editing, { ...changes, values: { host: 'example.invalid' } });
    const external = readFileSync(file, 'utf8') + '\n# external edit\n';
    writeFileSync(file, external);
    assert.throws(() => saveProfile(editing, edit), /changed on disk/);
    assert.equal(readFileSync(file, 'utf8'), external);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('new draft paths agree across connection actions and a bad destination only prevents saving', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  try {
    ensureConfiguration(dir);
    const catalog = await loadCatalog(dir);
    const edit = { ...changes, values: { host: 'example.invalid', auth: { identity_files: ['key'] } } };
    const draft = await profileDraft(catalog);
    const prepared = await prepareProfile(catalog, draft, edit, 'test');
    assert.deepEqual(resolveDraft(catalog, draft, edit).auth?.identity_files, resolveSpec(prepared.catalog, 'test', {}).auth?.identity_files);
    writeProfiles(dir, { test: 'host: [' });
    const bad = await profileDraft(catalog);
    assert.equal(resolveDraft(catalog, bad, edit).host, 'example.invalid');
    await assert.rejects(prepareProfile(catalog, bad, edit, 'test'));
    assert.equal(readFileSync(join(dir, 'profiles/test.yaml'), 'utf8'), 'host: [');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('saving through a symlink retains the link and updates every profile sharing the file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  try {
    writeProfiles(dir, {});
    const target = join(dir, 'target.yaml'), link = join(dir, 'profiles/test.yaml');
    writeFileSync(target, 'host: example.invalid\n');
    symlinkSync(target, link);
    symlinkSync('test.yaml', join(dir, 'profiles/other.yaml'));
    const catalog = await loadCatalog(dir), draft = await profileDraft(catalog, 'test');
    const other = await profileDraft(catalog, 'other');
    const prepared = await prepareProfile(catalog, draft, { ...changes, values: { port: 2222 } });
    saveProfile(draft, prepared);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(prepared.catalog, await loadCatalog(dir));
    assert.equal(resolveSpec(prepared.catalog, 'other', {}).port, 2222);
    const stale = await prepareProfile(prepared.catalog, other, changes);
    assert.throws(() => saveProfile(other, stale), /changed on disk/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('numeric profile IDs, YAML aliases and credential comments survive edits', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeProfiles(dir, { '001': 'host: a.invalid\nauth:\n  password: &s {source: prompt}\n  passphrase: *s\n' });
  const catalog = await loadCatalog(dir);
  const draft = await profileDraft(catalog, '001');
  const edit = { ...changes, values: { auth: { password: { source: 'literal' as const, value: 'new' } } } };
  assert.deepEqual(resolveDraft(catalog, draft, edit).auth?.passphrase, { source: 'prompt' });
  const prepared = await prepareProfile(catalog, draft, edit);
  assert.deepEqual(parse(prepared.source).auth.passphrase, { source: 'prompt' });
  writeProfiles(dir, { '001': 'host: a.invalid\nauth:\n  password: # production\n    source: literal # source\n    value: old # rotate\n' });
  const commented = await profileDraft(catalog, '001');
  const result = await prepareProfile(catalog, commented, edit);
  assert.match(result.source, /password:\n *# production\n *source: literal # source\n *value: new # rotate\n/);
  const replaced = await prepareProfile(catalog, commented, { ...changes, values: { auth: { password: { source: 'file', path: 'secret' } } } });
  assert.match(replaced.source, /password:\n *# production\n *source: file # source\n *path: secret\n/);
});

test('open drafts stay independent of settings and other profile saves', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeProfiles(dir, { first: 'host: first.invalid', second: 'host: second.invalid' });
  const initial = await loadCatalog(dir);
  const first = await profileDraft(initial, 'first'), second = await profileDraft(initial, 'second');
  const settings = await saveSettings(initial, { appearance: 'dark' });
  const one = await prepareProfile(settings, first, { ...changes, values: { port: 2222 } });
  saveProfile(first, one);
  const two = await prepareProfile(one.catalog, second, { ...changes, values: { port: 2200 } });
  saveProfile(second, two);
  assert.deepEqual(two.catalog, await loadCatalog(dir));
  assert.deepEqual(two.catalog.profiles.map(p => p.spec.port), [2222, 2200]);
  assert.equal(two.catalog.settings.appearance, 'dark');
});

test('drafts and unrelated edits preserve ignored YAML without returning rejected values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  try {
    const file = join(dir, 'profiles/edit.yaml');
    const profile = { host: 'example.invalid', auth: { password: { source: 'unknown', value: 'private' } },
      host_keys: { public_keys: ['ssh-unknown ignored'] }, tags: [true, 'kept'], extra: 'untouched' };
    writeProfiles(dir, { edit: yaml(profile), broken: 'false' });
    const catalog = await loadCatalog(dir), draft = await profileDraft(catalog, 'edit');
    assert.doesNotMatch(JSON.stringify(draft.profile), /ignored|private|untouched/);
    assert.deepEqual(draft.profile?.tags, ['kept']);
    assert.equal(resolveDraft(catalog, draft, changes).host, profile.host);
    const prepared = await prepareProfile(catalog, draft, { ...changes, values: { port: 2222 } });
    saveProfile(draft, prepared);
    assert.deepEqual(parse(readFileSync(file, 'utf8')), { ...profile, port: 2222 });
    assert.deepEqual(prepared.catalog.warnings, catalog.warnings);
  } finally { rmSync(dir, { recursive: true }); }
});

test('opening a draft checks only its own OpenSSH options from disk', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  try {
    writeProfiles(dir, { edit: '{}' });
    const catalog = await loadCatalog(dir);
    writeProfiles(dir, { edit: 'ssh: {LogLevel: invalid}', other: 'ssh: {ConnectTimeout: 377}' });
    const check = t.mock.method(childProcess, 'spawn');
    const draft = await profileDraft(catalog, 'edit');
    assert.deepEqual(draft.profile?.ssh, {});
    assert.equal(check.mock.callCount(), 1);
  } finally { rmSync(dir, { recursive: true }); }
});

test('comments alone leave empty defaults and an editable incomplete profile', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, { example: '# template\n' }, '# port: 2222\n');
  const catalog = await loadCatalog(root);
  assert.equal(catalog.warnings?.size, 0);
  assert.deepEqual(catalog.defaults, {});
  const draft = await profileDraft(catalog, 'example');
  assert.deepEqual(draft.profile, {});
  const prepared = await prepareProfile(catalog, draft, { ...changes, values: { host: 'example.invalid' } });
  saveProfile(draft, prepared);
  assert.match(readFileSync(draft.file, 'utf8'), /# template/);
  assert.deepEqual(prepared.catalog, await loadCatalog(root));
});

test('editing aliased authentication retains the original key and comments on retained list entries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, { example: `host: example.invalid
work_key: &key keys/work
template: &login
  method: key
  identity_files: [*key]
personal_key: &key keys/personal
auth: *login
tags:
  - " production " # deployment access
  - ops
` });
  const catalog = await loadCatalog(root);
  const draft = await profileDraft(catalog, 'example');
  const prepared = await prepareProfile(catalog, draft, {
    ...changes, values: { auth: { method: 'auto' } }, tags: ['ops', 'production', 'team'],
  });
  saveProfile(draft, prepared);
  assert.match(prepared.source, /" production " # deployment access/);
  assert.deepEqual(prepared.profile.auth?.identity_files, ['keys/work']);
  assert.deepEqual(prepared.catalog, await loadCatalog(root));
});
