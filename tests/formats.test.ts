import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalog, resolveSpec } from '../src/core/config';
import { defaultSettings } from '../src/shared';

test('format errors are bounded and do not disclose source credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-formats-'));
  try {
    for (const [name, source] of [
      ['broken', 'version: 4\ntheme: ["private-value"'],
      ['duplicate', 'version: 4\nversion: 4'],
      ['extra field', 'version: 4\ntheme: "tabs"'],
      ['extra mapping', 'version: 4\nsettings: {}'],
      ['wrong type', 'version: "4"'],
      ['unsupported', 'version: 99'],
      ['missing', ''],
    ]) {
      writeFileSync(join(dir, 'config.yaml'), source);
      await assert.rejects(loadCatalog(dir), error => error instanceof Error && !error.message.includes('private-value'), name);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test('omitted and blank usernames use the local account, including cleared inherited users', () => {
  const catalog = { defaults: {}, profiles: [], root: '', settings: defaultSettings };
  const host = 'example.invalid';
  for (const overrides of [{ host }, { host, user: '' }]) {
    const spec = resolveSpec(catalog, undefined, overrides);
    assert.equal(Boolean(spec.user), false);
  }
  const inherited = { ...catalog, defaults: { user: 'configured' } };
  assert.equal(resolveSpec(inherited, undefined, { host }).user, 'configured');
  assert.equal(resolveSpec(inherited, undefined, { host, user: '' }).user, '');
});
