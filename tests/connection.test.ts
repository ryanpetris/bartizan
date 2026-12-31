import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { startCore, state, writeProfiles } from './config-fixture';

test('disconnected sessions keep their terminals and follow profile and settings changes', async t => {
  const { root, core } = await startCore(t);
  const destination = 'host: 127.0.0.1\nport: 1\n';
  writeProfiles(root, { inherit: destination, override: destination + 'terminal: {font_size: 18}' });
  await core.request('reload-config');
  const connect = (profileId: string) => core.request('connect', [{ profileId }]);
  const inherited = await connect('inherit');
  const overridden = await connect('override');
  assert.notEqual(inherited, overridden);
  const initial = await state(core);
  const terminal = initial.terminals.find(tab => tab.connectionId === inherited);
  assert.ok(terminal);
  assert.deepEqual(initial.connections.find(c => c.id === inherited)?.availableApplications, ['vscode']);
  for (const id of [inherited, overridden]) await core.request('disconnect', [id]);
  await core.request('settings', [{ terminal: { font_size: 22 } }]);
  const current = await state(core);
  assert.equal(current.terminals.find(tab => tab.id === terminal.id)?.status, 'closed');
  assert.equal(current.connections.find(c => c.id === inherited)?.terminal.font_size, 22);
  assert.equal(current.connections.find(c => c.id === overridden)?.terminal.font_size, 18);
  await assert.rejects(core.request('refresh-remote-sessions', [inherited]), /Session integration is unavailable/);

  writeProfiles(root, { inherit: 'terminal: {font_size: 24}' });
  await core.request('reload-config');
  assert.equal((await state(core)).connections.find(c => c.id === inherited)?.terminal.font_size, 24);
  await assert.rejects(core.request('reconnect', [inherited]), /Host is required/);
  await core.request('remove-connection', [inherited]);
  const after = await state(core);
  assert.deepEqual(after.connections.map(c => c.id), [overridden]);
  assert.equal(after.terminals.some(tab => tab.connectionId === inherited), false);
});

test('omitted and cleared usernames use the local account unless a default is set', async t => {
  const { root, core } = await startCore(t);
  const host = { host: '127.0.0.1', port: 1 };
  async function username(user?: string) {
    const id = await core.request('connect', [{ ...host, user }]);
    await core.request('disconnect', [id]);
    const details = await core.request('details', [id]);
    await core.request('remove-connection', [id]);
    return details.username;
  }
  assert.equal(await username(), userInfo().username);
  assert.equal(await username(''), userInfo().username);
  writeFileSync(join(root, 'defaults.yaml'), 'user: configured');
  await core.request('reload-config');
  assert.equal(await username(), 'configured');
  assert.equal(await username(''), userInfo().username);
});

test('web connections open a terminal when the default tab needs the desktop', async t => {
  const { root, core } = await startCore(t, false);
  writeProfiles(root, { fixture: 'host: 127.0.0.1\nport: 1\ndefault_tab: desk\ntabs:\n  desk: {type: vnc}\n' });
  await core.request('reload-config');
  const profileId = 'fixture';
  const id = await core.request('connect', [{ profileId }]);
  const current = await state(core);
  assert.equal(current.terminals[0].connectionId, id);
  assert.equal(current.vncs.length, 0);
  assert.deepEqual(current.connections[0].availableApplications, []);
  await assert.rejects(core.request('connect', [{ profileId, tab: 'desk' }]), /unavailable saved tab/);
});
