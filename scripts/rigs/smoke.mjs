import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { withDirectory, launch } from './lib/harness.mjs';

await withDirectory('smoke', async (directory, cleanup) => {
  const config = join(directory, 'config');
  const { application, page, errors, modal, close, state } = await launch(directory, undefined, {
    env: { BARTIZAN_DATA_DIR: undefined, XDG_CONFIG_HOME: config },
  });
  cleanup(close);
  const paths = await application.evaluate(({ app, BrowserWindow }) => ({
    profile: app.getPath('userData'), session: app.getPath('sessionData'),
    storage: BrowserWindow.getAllWindows()[0].webContents.session.storagePath,
    httpCacheDisabled: app.commandLine.hasSwitch('disable-http-cache'),
  }));
  assert.equal((await state()).file, join(config, 'bartizan', 'settings.toml'));
  assert.equal(dirname(paths.profile), join(directory, 'cache', 'bartizan'));
  assert.equal(paths.session, paths.profile);
  assert.equal(paths.storage, null);
  assert.equal(paths.httpCacheDisabled, true);
  if (process.env.BARTIZAN_VERSION) assert.equal(await application.evaluate(({ app }) => app.getVersion()), process.env.BARTIZAN_VERSION, 'Packaged application version must match BARTIZAN_VERSION');
  await page.getByRole('button', { name: 'New Connection', exact: true }).click();
  const dialogs = await modal();
  // Without profiles, No Profiles offers New Profile too; this is the one beside the search.
  await page.locator('.connect .page-toolbar').getByRole('button', { name: 'New Profile', exact: true }).click();
  await dialogs.locator('[name="host"]').fill('example.invalid');
  await dialogs.locator('[name="username"]').fill('test');
  await dialogs.getByRole('button', { name: 'Preview Command' }).click();
  await dialogs.waitForFunction(() => document.querySelector('#connection-dialog pre')?.textContent?.includes('StrictHostKeyChecking=yes'));
  assert.deepEqual(errors, []);
  console.log('Electron launch, isolated preload, Connect, connection form, and SSH preview passed.');
});
