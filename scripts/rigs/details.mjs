import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withDirectory, startSshd, sshProfile, launch, writeConfig } from './lib/harness.mjs';
import { checkTerminalRecovery } from './lib/terminal-recovery.mjs';

await withDirectory('details', async (directory, cleanup) => {
  const sshd = await startSshd(directory); cleanup(sshd.stop);
  const config = await writeConfig(directory, { test: sshProfile(sshd) }, { remote_sessions: false });
  const app = await launch(directory, config); cleanup(app.close);
  const { api, page, waitState, application } = app;
  const id = await api('connect', { profileId: 'test' });
  await waitState(s => s.connections[0]?.status === 'connected');
  await app.chooseConnection(id);
  const security = !!(await api('details', id)).kex;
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
    await expect(details.getByRole('button')).toHaveCount(0);
    await expect(page).toHaveTitle('test · Connection Details — Bartizan');
    // Rail rules the connection's pages off from its items; the other themes keep them outside the scrolling list.
    if (theme === 'rail') assert.equal(await page.locator('.connection-pages').evaluate(node => getComputedStyle(node).borderTopWidth), '1px');
    else assert.equal(await tab.evaluate(node => Boolean(node.closest('.tabs-strip, .console-scroll'))), false);
    await api('settings', { remote_sessions: true });
    await expect(details.locator('.process-status')).toHaveText(['Running']);
    await expect(details.locator('.process-pid')).toHaveText(/^PID \d+$/);
    await expect(details.locator('[aria-labelledby="security-title"]')).toHaveCount(security ? 1 : 0);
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
        const connection = node.querySelector('[aria-labelledby="connection-title"]').getBoundingClientRect();
        const ssh = node.querySelector('[aria-labelledby="security-title"]')?.getBoundingClientRect();
        const processes = node.querySelector('.details-processes').getBoundingClientRect();
        const style = getComputedStyle(node);
        const wide = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= 720;
        const layout = ssh
          ? (wide ? Math.abs(connection.top - ssh.top) < 1 && ssh.left > connection.right : ssh.top >= connection.bottom)
          : Math.abs(connection.width - node.querySelector('.details-content').getBoundingClientRect().width) < 1;
        return layout && processes.top >= Math.max(connection.bottom, ssh?.bottom ?? 0) && node.scrollWidth <= node.clientWidth;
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
  await api('reconnect', id);
  await waitState(s => s.connections[0]?.status === 'connected');
  await expect(details.locator('.details-status')).toHaveText('Connected');
  await expect(details.locator('.process-row')).toHaveCount(0);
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
