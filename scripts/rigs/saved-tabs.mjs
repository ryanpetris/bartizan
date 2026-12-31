import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { freePort, launch, sshProfile, startSshd, withDirectory, writeConfig } from './lib/harness.mjs';

await withDirectory('saved-tabs', async (directory, cleanup) => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<title>Dashboard</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const sshd = await startSshd(directory);
  cleanup(sshd.stop);
  const profile = {
    ...sshProfile(sshd), tags: ['prod', 'logs'], default_tab: 'dashboard',
    tabs: {
      dashboard: { type: 'application', name: 'Grafana', url },
      docs: { type: 'browser', name: 'Documentation', url },
      logs: { type: 'terminal', name: 'Logs', directory, command: 'pwd; read answer' },
    },
  };
  const config = await writeConfig(directory, { fixture: profile, second: { ...profile, tags: ['test'] } }, { remote_sessions: false });
  const app = await launch(directory, config);
  cleanup(app.close);
  const { api, state, page, waitState, menu } = app;
  await app.recordOutput();
  const search = page.locator('.connect input');
  const connect = async query => {
    await page.getByRole('button', { name: 'New Connection', exact: true }).click();
    await search.fill(query);
    await search.press('Enter');
  };
  const current = page.locator('.nav-item[aria-current="page"]');
  const add = async name => {
    await page.locator('.connection-add:visible').click();
    await menu.choose(name);
    await expect(current).toContainText(name);
  };
  const children = page.locator('.saved-row');
  await expect(children).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand fixture' }).click();
  await expect(children).toHaveCount(3);
  await page.getByRole('button', { name: 'Collapse fixture' }).click();
  await search.fill('fixture');
  await search.press('ArrowRight');
  await expect(children).toHaveCount(3);
  await search.press('ArrowLeft');
  await expect(children).toHaveCount(0);
  await search.fill('grafana');
  await expect(children).toHaveCount(2);
  await search.fill('prod logs');
  await expect(children.locator('button')).toHaveAttribute('data-chosen');
  await search.fill('prod documentation');
  await expect(children).toHaveCount(1);
  await expect(children.locator('button')).toHaveAttribute('data-chosen');
  await search.press('Enter');
  const first = await waitState(s => s.workspaces[0]?.tabs[0]?.url === url && !s.workspaces[0].tabs[0].loading, 'saved browser');
  const id = first.connections[0].id;
  assert.equal(first.terminals.length, 0);
  assert.equal(first.workspaces.length, 1);
  assert.equal(first.workspaces[0].application, undefined);
  const hung = await app.application.evaluate(({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find(w => w.getURL() === url);
    contents.emit('unresponsive');
    return contents.getOSProcessId();
  }, url);
  await waitState(s => s.workspaces[0].tabs[0].error === 'Page not responding');
  await connect('prod documentation');
  await waitState(s => !s.workspaces[0].tabs[0].error && !s.workspaces[0].tabs[0].loading);
  await expect.poll(() => app.application.evaluate(({ webContents }, { url, hung }) =>
    webContents.getAllWebContents().some(w => w.getURL() === url && w.getOSProcessId() > 0 && w.getOSProcessId() !== hung),
    { url, hung })).toBe(true);
  await expect(current).toContainText('Documentation');
  await connect('fixture');
  await expect(current).toContainText('Documentation');
  assert.equal((await state()).workspaces.length, 1);
  await add('Grafana');
  await expect(page.locator('.browser-toolbar')).toBeHidden();
  await add('Logs');
  const logs = (await state()).terminals[0];
  await expect.poll(() => app.output(logs.id)).toContain(directory);
  await add('Documentation');
  await connect('fixture');
  await expect(current).toContainText('Documentation');
  await connect('prod grafana');
  await expect(current).toContainText('Grafana');
  const active = await state();
  assert.equal(active.connections.length, 1);
  assert.equal(active.workspaces.length, 2);
  assert.equal(active.workspaces[1].application.application, 'url');
  assert.equal(active.terminals.length, 1);
  await api('disconnect', id);
  await api('reconnect', id);
  const restored = await waitState(s => s.connections[0].status === 'connected');
  assert.equal(restored.terminals[0].status, 'closed');
  profile.tabs.logs.command = 'echo RELOADED; read answer';
  await writeConfig(directory, { fixture: profile }, { remote_sessions: false });
  await api('reloadConfig');
  await add('Logs');
  await expect.poll(() => app.output(logs.id)).toContain('RELOADED');
  assert.equal((await state()).terminals.length, 1);
  await api('closeTerminal', logs.id);
  for (const w of active.workspaces) await api('browser', w.id, 'close-workspace');
  await api('disconnect', id);
  await api('reconnect', id);
  const empty = await waitState(s => s.connections[0].status === 'connected');
  assert.equal(empty.terminals.length + empty.workspaces.length, 0);
  await page.locator('.nav-item[data-kind="details"]').click();
  await connect('fixture');
  await expect(current).toContainText('Grafana');
  assert.equal((await state()).terminals.length, 0);
  await connect('second');
  await waitState(s => s.workspaces.length === 2);
  await expect(current).toContainText('Grafana');
  assert.equal((await state()).terminals.length, 0);
  await api('connect', { profileId: 'fixture', tab: 'logs' });
  await waitState(s => s.terminals[0]?.status === 'connected');
  const draft = await api('profileDraft', 'fixture');
  await api('profileSave', { token: draft.token, values: { port: sshd.port === 2222 ? 2223 : 2222 }, reset: [], connect: false });
  await connect('prod logs');
  await expect(current).toContainText('Logs');
  await add('Grafana');
  assert.equal((await state()).workspaces.length, 2);
  await assert.rejects(api('connect', { profileId: 'fixture', tab: 'docs' }), /destination changed/);
  await api('disconnect', id);
  await assert.rejects(api('reconnect', id), /destination changed/);
  assert.equal((await state()).connections[0].status, 'closed');
  const corrected = { ...sshProfile(sshd), default_tab: 'logs', tabs: { logs: profile.tabs.logs } };
  await writeConfig(directory, { retry: { ...corrected, port: await freePort() } }, { remote_sessions: false });
  await api('reloadConfig');
  const retry = await api('connect', { profileId: 'retry' });
  const rejected = await waitState(s => s.connections.find(c => c.id === retry)?.status === 'closed');
  assert.ok(!rejected.terminals.some(t => t.connectionId === retry));
  await writeConfig(directory, { retry: corrected }, { remote_sessions: false });
  await api('reloadConfig');
  await connect('retry');
  await waitState(s => s.terminals.some(t => t.connectionId === retry && t.status === 'connected'));
  await expect(current).toContainText('Logs');
  assert.deepEqual(app.errors, []);
  console.log('Grouped search and the add menu open individual tabs. Profiles return to the selected tab and empty profiles use their default.');
});
