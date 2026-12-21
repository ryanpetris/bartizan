import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { launch, selectList, sshProfile, startSshd, withDirectory, writeConfig } from './lib/harness.mjs';

await withDirectory('dismiss', async (directory, cleanup) => {
  const sshd = await startSshd(directory, { passphrase: 'rig-passphrase' });
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { fixture: sshProfile(sshd) });
  const app = await launch(directory, config);
  cleanup(app.close);
  const { page, api, waitState, errors } = app;
  const dialogs = await app.modal();
  const add = page.locator('.rail').getByRole('button', { name: 'New Connection', exact: true });
  const connect = page.locator('.connect');
  const settingsButton = page.getByRole('button', { name: 'Settings', exact: true });
  const settings = dialogs.locator('#settings-dialog');
  const form = dialogs.locator('#connection-dialog');
  const prompt = dialogs.locator('#auth-dialog');
  /** Clicks the backdrop at the top left corner, clear of every dialog. */
  const backdrop = () => dialogs.mouse.click(8, 8);

  // A click on the backdrop dismisses a dialog, and focus returns to where it was; a press inside that is released outside does not.
  await settingsButton.click();
  await expect(settings).toBeVisible();
  const interfaceFont = settings.getByRole('button', { name: 'Font', exact: true });
  const box = await settings.locator('#settings-title').boundingBox();
  await dialogs.mouse.move(box.x + 10, box.y + box.height / 2);
  await dialogs.mouse.down();
  await dialogs.mouse.move(8, 8, { steps: 5 });
  await dialogs.mouse.up();
  await expect(settings).toBeVisible();
  await backdrop();
  await expect(settings).toBeHidden();
  await expect(settingsButton).toBeFocused();
  console.log('A click on the backdrop dismisses Settings and returns focus; a press inside released on the backdrop does not.');

  // A click on the backdrop that closes a select's list leaves the dialog open: the popup overlay covers the dialog's
  // overlay while the list is open, so the click reaches the popup overlay alone.
  await settingsButton.click();
  await interfaceFont.click();
  const list = await selectList(interfaceFont);
  await expect(list).toBeVisible();
  await list.page().mouse.click(8, 8);
  await expect(list).toHaveCount(0);
  await expect(settings).toBeVisible();
  await backdrop();
  await expect(settings).toBeHidden();
  console.log('A backdrop click that closes a select list leaves Settings open; the next one dismisses it.');

  // The connection form closes from the backdrop unless it has unsaved changes, which it shows for a while; Escape still closes it.
  const openForm = async () => {
    await add.click();
    await connect.getByRole('button', { name: 'New Profile', exact: true }).click();
    await expect(form).toBeVisible();
  };
  const notice = form.locator('.unsaved-notice');
  await openForm();
  await backdrop();
  await expect(form).toBeHidden();
  await openForm();
  const host = form.locator('[name="host"]');
  await host.fill('example.invalid');
  await backdrop();
  await expect(notice).toHaveText('Unsaved changes');
  await expect(form).toBeVisible();
  await expect(host).toBeFocused();
  await expect(notice).toHaveText('', { timeout: 5000 });
  await host.fill('');
  await backdrop();
  await expect(form).toBeHidden();
  await openForm();
  await host.fill('example.invalid');
  const touch = await dialogs.context().newCDPSession(dialogs);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 8, y: 8 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
  await expect(notice).toHaveText('Unsaved changes');
  await dialogs.mouse.move(8, 8);
  await dialogs.mouse.down();
  await dialogs.keyboard.press('Escape');
  await expect(form).toBeHidden();
  await dialogs.mouse.up();
  await add.click();
  await connect.getByRole('button', { name: 'Edit fixture', exact: true }).click();
  await expect(form).toBeVisible();
  await backdrop();
  await expect(form).toBeHidden();
  console.log('The connection form closes from the backdrop without changes, holds with a passing notice while it has them, and Escape still closes it.');

  // An authentication prompt is cancelled from the backdrop, as Escape does, unless something has been typed.
  // Its answer is hidden until shown, and hidden again on the next prompt.
  const passphrase = prompt.locator('#auth-response');
  await api('connect', { profileId: 'fixture' });
  await expect(prompt).toBeVisible();
  await expect(passphrase).toHaveAttribute('type', 'password');
  await prompt.getByRole('button', { name: 'Show Passphrase', exact: true }).click();
  await expect(passphrase).toHaveAttribute('type', 'text');
  await expect(passphrase).toBeFocused();
  await backdrop();
  await expect(prompt).toBeHidden();
  await waitState(s => s.connections[0]?.status === 'closed', 'the cancelled connection');
  await api('connect', { profileId: 'fixture' });
  await expect(prompt).toBeVisible();
  await expect(passphrase).toHaveAttribute('type', 'password');
  await passphrase.fill('rig-passphrase');
  await prompt.getByRole('button', { name: 'Show Passphrase', exact: true }).click();
  await expect(passphrase).toHaveValue('rig-passphrase');
  await prompt.getByRole('button', { name: 'Hide Passphrase', exact: true }).click();
  await expect(passphrase).toHaveAttribute('type', 'password');
  await backdrop();
  await expect(prompt.locator('.unsaved-notice')).toHaveText('Unsaved changes');
  await expect(prompt).toBeVisible();
  await passphrase.press('Enter');
  await waitState(s => s.connections[0]?.status === 'connected', 'the connection');
  console.log('A backdrop click cancels an untouched authentication prompt and holds one with a typed answer; Show reveals the answer in its field until the next prompt.');

  // Only the top dialog of a stack is dismissed.
  await settingsButton.click();
  await expect(settings).toBeVisible();
  await app.application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const header = page.locator('.modal-probe');
  const backdropColor = dialog => dialog.evaluate(node => getComputedStyle(node, '::backdrop').backgroundColor);
  const transparent = 'rgba(0, 0, 0, 0)';
  const quit = dialogs.locator('#quit-dialog');
  await expect(quit).toBeVisible();
  const tint = await backdropColor(quit);
  assert.notEqual(tint, transparent);
  await expect(header).toHaveCSS('background-color', tint);
  assert.equal(await backdropColor(settings), transparent);
  await backdrop();
  await expect(quit).toBeHidden();
  await expect(header).toHaveCSS('background-color', tint);
  await expect.poll(() => backdropColor(settings)).toBe(tint);
  await expect(settings).toBeVisible();
  await backdrop();
  await expect(settings).toBeHidden();
  await expect(header).toHaveCSS('background-color', transparent);
  assert.deepEqual(errors, []);
  console.log('A backdrop click dismisses only the dialog on top.');
});
