import { writeProfiles } from './config-fixture';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, statSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { ensureConfiguration, loadCatalog, resolveSpec } from '../src/core/config';
import { profileDraft, prepareProfile, saveProfile, saveSettings, resolveDraft } from '../src/core/profiles';

const changes = { values: {}, reset: [] };
test('edits preserve other profiles, defaults, raw paths, and secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  try {
    const file = join(dir, 'profiles/edited.yaml');
    const edited = { host: 'example.invalid', port: 22, tags: [' Team '], auth: { key_files: ['keys/key'], password: { literal: 'secret' } } };
    const other = 'host: other.invalid\nuser: other\n';
    writeProfiles(dir, { edited: stringify(edited), other }, 'port: 2222');
    chmodSync(file, 0o640);
    const catalog = await loadCatalog(dir), draft = await profileDraft(catalog, 'edited');
    const edit = { ...changes, values: { user: '' }, reset: ['port' as const] };
    const prepared = await prepareProfile(catalog, draft, edit);
    const resolved = resolveDraft(catalog, draft, edit);
    assert.equal(resolved.user, '');
    assert.equal(resolved.auth?.key_files?.[0], join(dir, 'keys/key'));
    saveProfile(draft, prepared);
    const raw = parse(readFileSync(file, 'utf8'));
    assert.equal(readFileSync(join(dir, 'defaults.yaml'), 'utf8'), 'port: 2222');
    assert.equal(readFileSync(join(dir, 'profiles/other.yaml'), 'utf8'), other);
    assert.deepEqual(raw.auth, edited.auth);
    assert.deepEqual(raw.tags, ['Team']);
    assert.equal(Object.hasOwn(raw, 'port'), false);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(resolveSpec(await loadCatalog(dir), 'edited', {}).port, 2222);
    assert.equal(resolveSpec(await loadCatalog(dir), 'edited', {}).user, '');
    const next = await prepareProfile(prepared.catalog, draft, { ...changes, values: { auth: { password: 'prompt' } }, tags: [] });
    saveProfile(draft, next);
    assert.deepEqual(parse(readFileSync(file, 'utf8')).auth, { key_files: ['keys/key'], password: 'prompt' });
    if (process.getuid?.() !== 0) {
      const before = readFileSync(file, 'utf8');
      chmodSync(file, 0o400);
      const readOnly = await prepareProfile(next.catalog, draft, { ...changes, values: { name: 'Read only' } });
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
    saveProfile(second, await prepareProfile(prepared.catalog, second, { ...changes, values: { name: 'Second' }, tags: ['team'] }, 'second'));
    assert.deepEqual((await loadCatalog(dir)).profiles.map(profile => [profile.id, profile.spec.name, profile.tags]), [['new', undefined, []], ['second', 'Second', ['team']]]);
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
    const edit = { ...changes, values: { host: 'example.invalid', auth: { key_files: ['key'] } } };
    const draft = await profileDraft(catalog);
    const prepared = await prepareProfile(catalog, draft, edit, 'test');
    assert.deepEqual(resolveDraft(catalog, draft, edit).auth?.key_files, resolveSpec(prepared.catalog, 'test', {}).auth?.key_files);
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

test('open drafts stay independent of settings and other profile saves', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeProfiles(dir, { first: 'host: first.invalid', second: 'host: second.invalid' });
  const initial = await loadCatalog(dir);
  const first = await profileDraft(initial, 'first'), second = await profileDraft(initial, 'second');
  const settings = await saveSettings(initial, { ui: { color_mode: 'dark' } });
  const one = await prepareProfile(settings, first, { ...changes, values: { port: 2222 } });
  saveProfile(first, one);
  const two = await prepareProfile(one.catalog, second, { ...changes, values: { port: 2200 } });
  saveProfile(second, two);
  assert.deepEqual(two.catalog, await loadCatalog(dir));
  assert.deepEqual(two.catalog.profiles.map(p => p.spec.port), [2222, 2200]);
  assert.equal(two.catalog.settings.ui.color_mode, 'dark');
});

test('edited and new profiles write only recognized fields in schema order', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, { edit: 'tags: [ops]\nhost: example.invalid\nextra: 1\n' });
  const catalog = await loadCatalog(root);
  const expected = 'name: Test\nhost: example.invalid\nport: 2222\ntags:\n  - ops\n';
  const values = { port: 2222, name: 'Test', host: 'example.invalid' };
  for (const id of ['edit', undefined]) {
    const draft = await profileDraft(catalog, id);
    const prepared = await prepareProfile(catalog, draft, { ...changes, tags: ['ops'], values }, id ?? 'new');
    saveProfile(draft, prepared);
    assert.equal(readFileSync(prepared.file, 'utf8'), expected);
  }
});

test('comments alone leave empty defaults and an editable incomplete profile', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-profile-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, { example: '# template\n' }, '# port: 2222\n');
  const catalog = await loadCatalog(root);
  assert.deepEqual(catalog.defaults, {});
  const draft = await profileDraft(catalog, 'example');
  assert.deepEqual(draft.profile, {});
  const prepared = await prepareProfile(catalog, draft, { ...changes, values: { host: 'example.invalid' } });
  saveProfile(draft, prepared);
  assert.equal(readFileSync(draft.file, 'utf8'), 'host: example.invalid\n');
  assert.deepEqual(prepared.catalog, await loadCatalog(root));
});

test('a built-in override survives save and preview, and resetting it restores inheritance', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-profiles-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, { work: 'host: example.invalid\nauth: {password: {literal: private}}' }, 'port: 2222\n');
  const catalog = await loadCatalog(root);
  const draft = await profileDraft(catalog, 'work');
  const edit = { values: { port: null, auth: { password: { file: 'password' } } }, reset: [] };
  assert.equal(resolveDraft(catalog, draft, edit).port, 22);
  saveProfile(draft, await prepareProfile(catalog, draft, edit));
  const saved = await loadCatalog(root);
  assert.deepEqual(saved.profiles[0].spec, { host: 'example.invalid', port: null, auth: { password: { file: join(root, 'password') } } });
  assert.equal(resolveSpec(saved, 'work', {}).port, 22);
  saveProfile(draft, await prepareProfile(saved, draft, { values: {}, reset: ['port'] }));
  assert.equal(resolveSpec(await loadCatalog(root), 'work', {}).port, 2222);
});

test('saved tabs survive profile edits without entering the SSH spec', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-tabs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tabs = {
    desktop: { type: 'vnc', password: { file: 'desktop.secret' }, view_only: true },
    monitor: { type: 'terminal', command: 'top', reconnect: 'restart' },
    editor: { type: 'application', builtin: 'vscode' },
    dashboard: { type: 'application', url: 'https://example.invalid/' },
    docs: { type: 'browser', url: 'https://example.invalid/docs' },
  };
  const raw = { host: 'example.invalid', tabs, default_tab: 'desktop' };
  writeProfiles(dir, { demo: stringify(raw) });
  const catalog = await loadCatalog(dir);
  const desktop = catalog.profiles[0].tabs!.desktop;
  assert.ok(desktop.type === 'vnc');
  assert.deepEqual(desktop.password, { file: join(dir, 'desktop.secret') });
  const draft = await profileDraft(catalog, 'demo');
  assert.ok(!('tabs' in resolveDraft(catalog, draft, changes)));
  const prepared = await prepareProfile(catalog, draft, { ...changes, values: { name: 'Test' } });
  saveProfile(draft, prepared);
  assert.deepEqual(parse(readFileSync(prepared.file, 'utf8')), { ...raw, name: 'Test' });
});
