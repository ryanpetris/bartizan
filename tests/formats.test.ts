import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startCore, state } from './config-fixture';

test('format errors do not disclose source credentials in replies or snapshots', async t => {
  const { root, core } = await startCore(t);
  for (const [name, source] of [
    ['broken', 'version: 4\ntheme: ["private-value"'],
    ['duplicate', 'version: 4\nversion: 4'],
    ['extra field', 'version: 4\ntheme: "tabs"'],
    ['extra mapping', 'version: 4\nsettings: {}'],
    ['wrong type', 'version: "4"'],
    ['unsupported', 'version: 99'],
    ['missing', ''],
  ]) {
    writeFileSync(join(root, 'config.yaml'), source);
    await assert.rejects(core.request('reload-config'), error => error instanceof Error && !error.message.includes('private-value'), name);
    assert.match((await state(core)).configError!, /config\.yaml/);
    assert.doesNotMatch(JSON.stringify(await core.snapshot()), /private-value/);
  }
});
