import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { join } from 'node:path';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { parse, stringify } from 'smol-toml';
import { openConnect } from './profile-launch.mjs';
import { chooseOption } from './harness.mjs';

export async function testHostKeyPins(app, config, publicKey, wrong) {
  const { page, state, api } = app;
  const rig = join(config, 'profiles/rig.toml'), pinnedFile = join(config, 'profiles/pinned.toml'), defaults = join(config, 'defaults.toml');
  const original = await readFile(rig, 'utf8');
  const wait = (id, status) => expect.poll(async () => (await state()).connections.find(c => c.id === id)?.status).toBe(status);
  const close = async id => { await api('disconnect', id); await api('removeConnection', id); };
  /** Writes the configuration with a `pinned` copy of the rig profile and reloads it. */
  const pinned = async (host_keys, auth = {}) => {
    const profile = parse(original);
    await writeFile(pinnedFile, stringify({ ...profile, host_keys, auth: { ...profile.auth, ...auth } }));
    await api('reloadConfig');
  };
  await page.evaluate(() => {
    window.rigPinOutput = '';
    window.rigPinPrompts = [];
    window.rigPinOff = window.bartizan.onEvent(event => {
      if (event.type === 'data') window.rigPinOutput += event.data;
      if (event.type === 'state') window.rigPinPrompts.push(...event.state.challenges);
    });
  });
  try {
    for (const policy of ['ask', 'strict', 'accept-new', 'off']) {
      await page.evaluate(() => { window.rigPinOutput = ''; window.rigPinPrompts = []; });
      await pinned({ policy, public_keys: [wrong] }, { passphrase: { source: 'prompt' } });
      const id = await api('connect', { profileId: 'pinned' });
      await wait(id, 'closed');
      assert.match(await page.evaluate(() => window.rigPinOutput), /Host key does not match any configured public key/);
      assert.equal(await page.evaluate(() => window.rigPinPrompts.length), 0);
      await api('removeConnection', id);
    }
    await pinned({ policy: 'off', public_keys: [wrong, publicKey] });
    const id = await api('connect', { profileId: 'pinned' });
    await wait(id, 'connected');
    const terminal = await api('newTerminal', id);
    await expect.poll(async () => (await state()).terminals.find(t => t.id === terminal)?.status).toBe('connected');
    const draft = await api('profileDraft', 'pinned');
    const preview = await api('profilePreview', { token: draft.token, values: {}, reset: [] });
    assert.ok(preview.includes('StrictHostKeyChecking=yes'));
    assert.ok(preview.includes('UserKnownHostsFile=none'));
    await close(id);
    await writeFile(rig, original);
    await writeFile(defaults, stringify({ host_keys: { public_keys: [publicKey] } }));
    await api('reloadConfig');
    const edit = async () => (await openConnect(page)).locator('.profile-row[data-id="rig"] .profile-edit').click();
    const dialogs = await app.modal();
    await edit();
    await dialogs.locator('#connection-tab-host-keys').click();
    const field = dialogs.locator('[data-path="host_keys.public_keys"]');
    const mode = field.getByRole('button', { name: 'Public Keys', exact: true });
    await expect(mode).toHaveAttribute('value', '');
    await expect(mode).toContainText(publicKey);
    await chooseOption(mode, 'custom');
    await dialogs.locator('#connection-dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(field.locator('.field-error')).toHaveText('Add at least one public key');
    await field.getByRole('textbox').fill('ssh-ed25519 invalid');
    await dialogs.locator('#connection-dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(field.locator('.field-error')).toBeVisible();
    assert.equal((await state()).connections.length, 0);
    await field.getByRole('textbox').fill(publicKey);
    await dialogs.locator('#connection-dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialogs.locator('#connection-dialog')).not.toBeVisible();
    const custom = await api('connect', { profileId: 'rig' });
    await wait(custom, 'connected');
    assert.deepEqual((await state()).profiles.find(p => p.id === 'rig').spec.host_keys.public_keys, [publicKey]);
    await close(custom);
    await edit();
    await dialogs.locator('#connection-tab-host-keys').click();
    await chooseOption(mode, 'none');
    await field.getByRole('button', { name: 'Reset Public Keys' }).click();
    await expect(mode).toHaveAttribute('value', '');
    await chooseOption(mode, 'none');
    await dialogs.locator('#connection-dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialogs.locator('#connection-dialog')).not.toBeVisible();
    assert.deepEqual((await state()).profiles.find(p => p.id === 'rig').spec.host_keys.public_keys, []);
    const cleared = await api('connect', { profileId: 'rig' });
    await wait(cleared, 'connected');
    assert.deepEqual((await state()).profiles.find(p => p.id === 'rig').spec.host_keys.public_keys, [publicKey]);
    await close(cleared);
    console.log('Host key pins reject mismatches before authentication under every policy, accept matching keys in multiplexed terminals, and support inheritance, validation, and clearing.');
  } finally {
    await page.evaluate(() => window.rigPinOff());
    await rm(pinnedFile, { force: true });
    await rm(defaults, { force: true });
    await writeFile(rig, original);
    await api('reloadConfig');
  }
}
