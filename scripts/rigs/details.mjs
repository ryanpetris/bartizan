import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withDirectory, startSshd, sshProfile, launch, writeConfig } from './lib/harness.mjs';
import { checkTerminalRecovery } from './lib/terminal-recovery.mjs';

await withDirectory('details', async (directory, cleanup) => {
  const sshd = await startSshd(directory); cleanup(sshd.stop);
  const config = await writeConfig(directory, {
    test: sshProfile(sshd),
    challenge: { ...sshProfile(sshd), trust: { on_unknown: 'ask' } },
  }, { remote_sessions: false });
  const app = await launch(directory, config); cleanup(app.close);
  const { api, page, waitState, application } = app;
  const id = await api('connect', { profileId: 'test' });
  await waitState(s => s.connections[0]?.status === 'connected');
  await app.chooseConnection(id);
  const info = await api('details', id);
  const fingerprint = execFileSync('ssh-keygen', ['-lf', sshd.hostKey, '-E', 'sha256'], { encoding: 'utf8' }).split(' ')[1];
  assert.equal(info.fingerprint, fingerprint);
  assert.equal(info.remoteAddress, `${sshd.host}:${sshd.port}`);
  assert.match(info.server, /^SSH-2\.0-OpenSSH/);
  const clipboard = () => application.evaluate(({ clipboard }) => clipboard.readText());
  const tab = page.locator('.nav-item[data-kind="details"]');
  const details = page.locator('.connection-details');
  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { ui: { theme } });
    const transfers = page.locator('.nav-item[data-kind="transfers"]');
    await expect(transfers).toHaveAttribute('draggable', 'false');
    await transfers.click();
    await expect(page.getByRole('searchbox', { name: 'Search transfers' })).toBeFocused();
    await expect(page.getByText('No transfers yet')).toBeVisible();
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute('draggable', 'false');
    await tab.click();
    await expect(tab).toHaveAttribute('aria-current', 'page');
    await expect(details).toBeVisible();
    await expect(details).toBeFocused();
    await expect(details.locator('.details-status')).toHaveText('Connected');
    // Once started, the helper keeps running until disconnection.
    await expect(details.locator('.process-row')).toHaveCount(theme === 'rail' ? 0 : 1);
    await expect(details.locator('.details-duration')).toHaveText(/Connected for \d+:\d{2}:\d{2}/);
    await expect(details.locator('.details-endpoint .mono')).toHaveText([info.localAddress, info.remoteAddress]);
    await expect(details.locator('.details-settings')).toContainText('Public key');
    await expect(details.locator('.details-identity dd')).toHaveText([info.server, fingerprint]);
    await details.getByRole('button', { name: 'Copy address' }).click();
    await expect.poll(clipboard).toBe(`${info.username}@${info.remoteAddress}`);
    await details.getByRole('button', { name: 'Copy host key fingerprint' }).click();
    await expect.poll(clipboard).toBe(fingerprint);
    await expect(page).toHaveTitle('test · Connection Details — Bartizan');
    // Rail rules the connection's pages off from its items; the other themes keep them outside the scrolling list.
    if (theme === 'rail') assert.equal(await page.locator('.connection-pages').evaluate(node => getComputedStyle(node).borderTopWidth), '1px');
    else assert.equal(await tab.evaluate(node => Boolean(node.closest('.tabs-strip, .console-scroll'))), false);
    await api('settings', { remote_sessions: true });
    await expect(details.locator('.process-status')).toHaveText(['Running']);
    await expect(details.locator('.process-pid')).toHaveText(/^PID \d+$/);
    if (theme === 'rail') {
      const processId = (await app.state()).connections[0].processes[0].id;
      await page.reload();
      await app.chooseConnection(id);
      await tab.click();
      await expect(details.locator('.process-row')).toHaveAttribute('data-id', processId);
    }
    for (const width of [800, 1050, 1250]) {
      await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 820), width);
      await page.waitForFunction(width => innerWidth === width, width);
      await expect.poll(() => details.evaluate(node => {
        const settings = node.querySelector('.details-settings');
        const processes = node.querySelector('.details-processes');
        return processes.getBoundingClientRect().top >= settings.getBoundingClientRect().bottom
          && node.scrollWidth <= node.clientWidth;
      })).toBe(true);
    }
    if (process.env.BARTIZAN_DETAILS_SCREENSHOTS) await page.screenshot({ path: join(process.env.BARTIZAN_DETAILS_SCREENSHOTS, `details-${theme}.png`) });
    await api('settings', { remote_sessions: false });
    await expect(details.locator('.process-status')).toHaveText(['Running']);
  }
  const terminal = (await app.state()).terminals[0].id;
  await api('closeTerminal', terminal);
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(details).toBeVisible();
  await api('disconnect', id);
  await expect(details.locator('.details-status')).toContainText('Disconnected');
  await expect(details.locator('.process-row')).toHaveCount(0);
  await expect(details.locator('.details-duration')).toHaveCount(0);
  await expect(details.getByRole('heading', { name: 'Last connection' })).toBeVisible();
  await api('reconnect', id);
  await waitState(s => s.connections[0]?.status === 'connected');
  await expect(details.locator('.details-status')).toHaveText('Connected');
  await expect(details.locator('.process-row')).toHaveCount(0);
  await expect(details.locator('.details-duration')).toBeVisible();
  await expect(details.locator('.details-endpoint .mono').first()).toHaveText((await api('details', id)).localAddress);

  const attempt = await api('connect', { profileId: 'challenge' });
  const prompt = (await app.modal()).locator('#auth-dialog');
  await prompt.getByRole('button', { name: 'Cancel' }).click();
  await app.chooseConnection(attempt);
  await tab.click();
  await expect(details.getByRole('heading', { name: 'Last connection attempt' })).toBeVisible();
  await expect(details.locator('.details-duration')).toHaveCount(0);
  await expect(details.locator('.details-settings')).toHaveCount(0);

  await checkTerminalRecovery({
    page, api, state: app.state, config, sshd, sizes: [[1250, 820], [800, 500]],
    resize: async (width, height) => {
      await application.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setSize(width, height), [width, height]);
      await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, [width, height]);
    },
  });
  assert.deepEqual(app.errors, []);
  console.log('Connection details stay pinned across themes, empty sessions and reconnects, and terminals show and recover from failed and closed connections.');
});
