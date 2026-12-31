import { expect } from '@playwright/test';

export async function submitSaveFile(app, directory, name, remote = false) {
  const picker = (await app.modal()).getByRole('dialog', { name: 'Save File' });
  if (remote) await picker.locator('.file-picker-sources button').last().click();
  await expect(picker.locator('.file-list')).toHaveAttribute('aria-busy', 'false');
  await picker.locator('.file-crumbs button:not(:first-child)').last().click();
  await picker.getByLabel('Path').fill(directory);
  await picker.getByLabel('Path').press('Enter');
  await expect(picker.locator('.file-crumbs button').last()).toHaveText(directory.split('/').at(-1));
  await picker.getByLabel('File name').fill(name);
  await picker.getByRole('button', { name: 'Save', exact: true }).click();
  return picker;
}

export async function saveFile(app, directory, name, remote = false) {
  const picker = await submitSaveFile(app, directory, name, remote);
  await expect(picker).toBeHidden();
}
