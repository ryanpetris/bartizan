import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settingsPatchSchema } from '../src/core/settings';
import { defaultSettings } from '../src/shared';
import { ensureConfiguration, loadCatalog, parseConfiguration } from '../src/core/config';
import { profileDraft, prepareProfile, saveProfile, saveSettings } from '../src/core/profiles';

test('settings and profiles persist together without losing unrelated values', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-settings-'));
  const file = join(directory, 'settings.yaml');
  try {
    ensureConfiguration(directory);
    let catalog = await loadCatalog(directory);
    assert.deepEqual(catalog.settings, defaultSettings);
    const draft = await profileDraft(catalog);
    const prepared = await prepareProfile(catalog, draft, { values: { host: 'example.invalid' }, reset: [] }, 'fixture');
    saveProfile(draft, prepared);
    const settings = { ...defaultSettings, remote_sessions: false, ui: { ...defaultSettings.ui, font: '', focus_outlines: 'always' as const, color_mode: 'system' as const, theme: 'tabs' as const }, terminal: { ...defaultSettings.terminal, ligatures: false, webgl: false, color_mode: 'match' as const, font: 'DejaVu Sans Mono', font_size: 18 } };
    catalog = await saveSettings(prepared.catalog, settings);
    assert.deepEqual((await loadCatalog(directory)).settings, settings);
    assert.equal(catalog.profiles[0].spec.host, 'example.invalid');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const before = readFileSync(file, 'utf8');
    for (const patch of [{ terminal: { font_size: 0 } }, { terminal: { font_size: 33 } }, { terminal: { font_size: 12.5 } }, { terminal: { font: 'bad\nfont' } }, { terminal: { font: 'x'.repeat(257) } }, { ui: { color_mode: 'automatic' } }, { terminal: { color_mode: 'system' } }, { ui: { theme: 'unknown' } }, { terminal: { webgl: 'false' } }, { ui: { focus_outlines: 'true' } }, { unknown: true }]) {
      assert.equal(settingsPatchSchema.safeParse(patch).success, false);
    }
    await assert.rejects(saveSettings(catalog, { terminal: { font_size: NaN } }));
    assert.equal(readFileSync(file, 'utf8'), before);
    const edited = await profileDraft(catalog, 'fixture');
    const changed = await prepareProfile(catalog, edited, { values: { port: 2222, remote_sessions: true, terminal: { font: '', font_size: 20, ligatures: true, webgl: true } }, reset: [] });
    saveProfile(edited, changed);
    let saved = await loadCatalog(directory);
    assert.deepEqual(saved.settings, settings);
    assert.equal(saved.profiles[0].spec.port, 2222);
    assert.equal(saved.profiles[0].spec.remote_sessions, true);
    assert.deepEqual(saved.profiles[0].spec.terminal, { font: '', font_size: 20, ligatures: true, webgl: true });
    await saveSettings(catalog, { ui: { color_mode: 'light' } });
    const updated = await loadCatalog(directory);
    assert.deepEqual(updated.profiles, saved.profiles);
    assert.deepEqual(updated.settings, { ...settings, ui: { ...settings.ui, color_mode: 'light' } });
    const resetDraft = await profileDraft(updated, 'fixture');
    const reset = await prepareProfile(updated, resetDraft, { values: {}, reset: ['remote_sessions', 'terminal.font', 'terminal.font_size', 'terminal.ligatures', 'terminal.webgl'] });
    saveProfile(resetDraft, reset);
    saved = await loadCatalog(directory);
    assert.equal(saved.profiles[0].spec.terminal, undefined);
    assert.equal(saved.profiles[0].spec.remote_sessions, undefined);
    assert.deepEqual(parseConfiguration(file), { ...settings, ui: { ...settings.ui, color_mode: 'light' } });
    writeFileSync(file, 'invalid source');
    const initial = await loadCatalog(directory, { startup: true, onError: () => {} });
    await saveSettings(initial, { ui: { color_mode: 'dark' } });
    assert.deepEqual(parseConfiguration(file), { ui: { color_mode: 'dark' } });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('settings saves write only recognized, explicit fields', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-settings-'));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, 'settings.yaml');
  ensureConfiguration(root);
  writeFileSync(file, 'ui: {color_mode: dark} # theme\nfuture: true\n');
  const catalog = await loadCatalog(root);
  writeFileSync(file, 'ui: {color_mode: light}\nfuture: true\nterminal: {font_size: 21}\n');
  const saved = await saveSettings(catalog, { terminal: { ligatures: false } });
  assert.equal(readFileSync(file, 'utf8'), 'ui:\n  color_mode: light\nterminal:\n  font_size: 21\n  ligatures: false\n');
  assert.deepEqual(saved, await loadCatalog(root));
  const font = 'Example Font '.repeat(10).trim();
  await saveSettings(saved, { terminal: { font } });
  assert.ok(readFileSync(file, 'utf8').includes(font));
});
