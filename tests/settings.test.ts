import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../src/client';
import { withSettings, type SettingsPatch } from '../src/shared';
import { dispatch } from '../src/transport';
import { startCore, state, writeProfiles } from './config-fixture';

test('the client can edit a profile across settings changes and reload both', async t => {
  const { root, core } = await startCore(t);
  const api = createClient({
    request: request => dispatch(request, (method, args) => core.request(method, args)),
    onEvent: () => () => {},
  });
  const initial = await state(core);
  assert.deepEqual(initial.defaults, initial.builtins);
  assert.equal(initial.builtins.terminal?.font_size, initial.settings.terminal.font_size);
  assert.ok(!initial.configured.includes('auth.method'));
  assert.ok(initial.configured.includes('terminal.webgl'));
  const { token } = await api.profileDraft();
  await assert.rejects(api.validateProfile({ token, values: {}, reset: [] }), { fields: { host: 'Host is required' } });
  const patch: SettingsPatch = { ui: { theme: 'tabs' }, terminal: { font_size: 18 }, remote_sessions: false };
  await api.settings(patch);
  const values = { host: 'example.invalid', terminal: { font_size: 20 } };
  const saved = await api.profileSave({ id: 'fixture', token, values, reset: [], connect: false });
  assert.deepEqual(saved, { profileId: 'fixture' });
  await api.reloadConfig();
  const current = await state(core);
  assert.deepEqual(current.settings, withSettings(initial.settings, patch));
  assert.equal(current.defaults.terminal?.font_size, 18);
  assert.equal(current.defaults.remote_sessions, false);
  assert.deepEqual(current.builtins, initial.builtins);
  assert.deepEqual(current.profiles[0].spec, values);
  const path = join(root, 'settings.yaml');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = readFileSync(path, 'utf8');
  await assert.rejects(api.settings({ terminal: { font_size: NaN } }));
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.deepEqual((await state(core)).settings, current.settings);
});

test('web snapshots distinguish inherited values from built-in resets after reload', async t => {
  const { root, core } = await startCore(t, false);
  writeFileSync(join(root, 'defaults.yaml'), [
    'user: deploy', 'port: 2200', 'auth: {method: password, password: {literal: private}}',
    'ssh: {tcp_timeout: null, forward_agent: false}',
  ].join('\n'));
  writeProfiles(root, { inherited: 'host: example.invalid', reset: 'host: example.invalid\nuser: null\nport: null' });
  await core.request('reload-config');
  const { profiles, defaults, builtins, configured } = await state(core);
  assert.deepEqual(profiles.map(p => p.endpoint), [{ user: 'deploy', port: 2200 }, { user: null, port: builtins.port }]);
  assert.equal(defaults.auth?.method, 'password');
  assert.equal(builtins.auth?.method, 'auto');
  assert.deepEqual(defaults.auth?.password, { literal: true });
  assert.equal(defaults.ssh?.tcp_timeout, builtins.ssh?.tcp_timeout);
  assert.ok(configured.includes('auth.method'));
  assert.ok(configured.includes('ssh.forward_agent'));
  assert.ok(!configured.includes('ssh.tcp_timeout'));
});
