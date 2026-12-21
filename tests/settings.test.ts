import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settingsSchema } from '../src/core/settings';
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
    const prepared = await prepareProfile(catalog, draft, { token: '00000000-0000-4000-8000-000000000000', values: { host: 'example.invalid' }, reset: [] }, 'fixture');
    saveProfile(draft, prepared);
    const settings = { ...defaultSettings, interfaceFont: '', remoteSessionIntegration: false, terminalLigatures: false, terminalWebgl: false, alwaysShowFocusOutlines: true, appearance: 'system' as const, terminalAppearance: 'match' as const, theme: 'tabs' as const, terminalFont: 'DejaVu Sans Mono', terminalFontSize: 18 };
    catalog = await saveSettings(prepared.catalog, settings);
    assert.deepEqual((await loadCatalog(directory)).settings, settings);
    assert.equal(catalog.profiles[0].spec.host, 'example.invalid');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const before = readFileSync(file, 'utf8');
    for (const patch of [{ terminalFontSize: 0 }, { terminalFontSize: 33 }, { terminalFontSize: 12.5 }, { terminalFont: 'bad\nfont' }, { terminalFont: 'x'.repeat(257) }, { appearance: 'automatic' }, { terminalAppearance: 'system' }, { theme: 'unknown' }, { terminalWebgl: 'false' }, { alwaysShowFocusOutlines: 'true' }, { unknown: true }]) {
      assert.equal(settingsSchema.safeParse({ ...settings, ...patch }).success, false);
    }
    await assert.rejects(saveSettings(catalog, { terminalFontSize: NaN }));
    assert.equal(readFileSync(file, 'utf8'), before);
    const edited = await profileDraft(catalog, 'fixture');
    const changed = await prepareProfile(catalog, edited, { token: '00000000-0000-4000-8000-000000000000', values: { port: 2222, remote_sessions: true, terminal: { font: '', font_size: 20, ligatures: true, webgl: true } }, reset: [] });
    saveProfile(edited, changed);
    let saved = await loadCatalog(directory);
    assert.deepEqual(saved.settings, settings);
    assert.equal(saved.profiles[0].spec.port, 2222);
    assert.equal(saved.profiles[0].spec.remote_sessions, true);
    assert.deepEqual(saved.profiles[0].spec.terminal, { font: '', font_size: 20, ligatures: true, webgl: true });
    await saveSettings(catalog, { appearance: 'light' });
    const updated = await loadCatalog(directory);
    assert.deepEqual(updated.profiles, saved.profiles);
    assert.deepEqual(updated.settings, { ...settings, appearance: 'light' });
    const resetDraft = await profileDraft(updated, 'fixture');
    const reset = await prepareProfile(updated, resetDraft, { token: '00000000-0000-4000-8000-000000000000', values: {}, reset: ['remote_sessions', 'terminal.font', 'terminal.font_size', 'terminal.ligatures', 'terminal.webgl'] });
    saveProfile(resetDraft, reset);
    saved = await loadCatalog(directory);
    assert.equal(saved.profiles[0].spec.terminal, undefined);
    assert.equal(saved.profiles[0].spec.remote_sessions, undefined);
    assert.deepEqual(parseConfiguration(file).toJS(), { ...settings, appearance: 'light' });
    writeFileSync(file, 'invalid source');
    await assert.rejects(saveSettings(catalog, { appearance: 'dark' }));
    assert.equal(readFileSync(file, 'utf8'), 'invalid source');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('settings keep unrelated aliases and preserve their comments when detached', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-settings-'));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, 'settings.yaml');
  ensureConfiguration(root);
  writeFileSync(file, 'appearance: &shade dark\nterminalAppearance: *shade # follow appearance\n');
  const saved = await saveSettings(await loadCatalog(root), { terminalLigatures: false });
  assert.match(readFileSync(file, 'utf8'), /terminalAppearance: \*shade\s+# follow appearance/);
  const changed = await saveSettings(saved, { appearance: 'light' });
  assert.equal(changed.settings.terminalAppearance, 'dark');
  assert.match(readFileSync(file, 'utf8'), /terminalAppearance: dark\s+# follow appearance/);
});
