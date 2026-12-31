import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../src/client';
import { defaultSettings, withSettings, type SettingsPatch } from '../src/shared';
import { dispatch } from '../src/transport';
import { startCore, state } from './config-fixture';

test('the client can edit a profile across settings changes and reload both', async t => {
  const { root, core } = await startCore(t);
  const api = createClient({
    request: request => dispatch(request, (method, args) => core.request(method, args)),
    onEvent: () => () => {},
  });
  assert.deepEqual((await state(core)).settings, defaultSettings);
  const { token } = await api.profileDraft();
  await assert.rejects(api.validateProfile({ token, values: {}, reset: [] }), { fields: { host: 'Host is required' } });
  const patch: SettingsPatch = { ui: { theme: 'tabs' }, terminal: { font_size: 18 }, remote_sessions: false };
  await api.settings(patch);
  const values = { host: 'example.invalid', terminal: { font_size: 20 } };
  const saved = await api.profileSave({ id: 'fixture', token, values, reset: [], connect: false });
  assert.deepEqual(saved, { profileId: 'fixture' });
  await api.reloadConfig();
  const current = await state(core);
  assert.deepEqual(current.settings, withSettings(defaultSettings, patch));
  assert.deepEqual(current.profiles[0].spec, values);
  const path = join(root, 'settings.yaml');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = readFileSync(path, 'utf8');
  await assert.rejects(api.settings({ terminal: { font_size: NaN } }));
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.deepEqual((await state(core)).settings, current.settings);
});
