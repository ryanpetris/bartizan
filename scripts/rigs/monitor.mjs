import { execFileSync } from 'node:child_process';
import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withDirectory, startSshd, sshProfile, launch, writeConfig } from './lib/harness.mjs';

execFileSync('python3', ['-B', 'tests/system-monitor.py'], { stdio: 'inherit' });

await withDirectory('monitor', async (directory, cleanup) => {
  const sshd = await startSshd(directory);
  cleanup(sshd.stop);
  const config = await writeConfig(directory, { fixture: sshProfile(sshd) }, { remote_sessions: false });
  const app = await launch(directory, config);
  cleanup(app.close);
  const { page, application, api, waitState } = app;
  const id = await api('connect', { profileId: 'fixture' });
  await waitState(s => s.connections[0]?.status === 'connected');
  await app.chooseConnection(id);
  const tab = page.locator('.nav-item[data-kind="monitor"]');
  const view = page.locator('.system-monitor');
  await expect(tab).toHaveAttribute('draggable', 'false');
  assert.deepEqual((await app.state()).connections[0].processes, []);
  await page.evaluate(() => {
    window.samples = [];
    window.bartizan.onEvent(event => {
      if (event.type === 'monitor') window.samples.push(event.sample?.history.length);
    });
  });
  await tab.click();
  await expect(view).toBeFocused();
  const cpu = view.locator('[data-metric="cpu"] strong');
  const layout = () => view.locator('.monitor-graph, .monitor-cores').evaluateAll(charts => charts.map(chart => {
    const { x, y, width, height } = chart.getBoundingClientRect();
    return { x, y, width, height };
  }));
  await expect(cpu).toHaveText('—');
  const initial = await layout();
  await expect(view.locator('[data-metric="memory"]')).toBeVisible();
  await expect(view.locator('.monitor-cores meter').first()).toBeVisible();
  await expect(page).toHaveTitle('fixture · System Monitor — Bartizan');
  await expect(cpu).toHaveText(/%$/);
  assert.deepEqual(await layout(), initial);
  const memory = view.locator('[data-metric="memory"] polyline');
  const points = await memory.evaluate(line => [...line.points].map(point => point.x));
  assert.ok(points[0] > 0 && points[0] < points.at(-1));
  await expect.poll(() => page.evaluate(() => window.samples.at(-1))).toBeGreaterThan(2);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await expect(view.locator('.monitor-content')).toHaveCount(0);
  await page.evaluate(() => { window.samples = []; });
  await page.waitForTimeout(1500);
  assert.deepEqual(await page.evaluate(() => window.samples), []);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
  await expect(view.locator('[data-metric="cpu"]')).toBeVisible();
  assert.equal(await page.evaluate(() => window.samples[0]), 1);
  for (const theme of ['rail', 'tabs', 'console']) {
    await api('settings', { ui: { theme, color_mode: theme === 'tabs' ? 'dark' : 'light' } });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const width of [1250, 800]) {
      await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 820), width);
      await page.waitForFunction(width => innerWidth === width, width);
      await expect.poll(() => view.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      if (process.env.BARTIZAN_MONITOR_SCREENSHOTS) await page.screenshot({ path: join(process.env.BARTIZAN_MONITOR_SCREENSHOTS, `${theme}-${width}.png`) });
    }
  }
  await page.locator('.nav-item[data-kind="details"]').click();
  await expect(view).toHaveCount(0);
  await api('details', id);
  await page.evaluate(() => { window.samples = []; });
  await page.waitForTimeout(1500);
  assert.deepEqual(await page.evaluate(() => window.samples), []);
  await tab.click();
  await expect(view.locator('[data-metric="memory"]')).toBeVisible();
  assert.equal(await page.evaluate(() => window.samples[0]), 1);
  await api('disconnect', id);
  await expect(view).toHaveText('Disconnected');
  await api('reconnect', id);
  await expect(view.locator('[data-metric="cpu"]')).toBeVisible();
  assert.deepEqual(app.errors, []);
});
