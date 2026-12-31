import { expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { openSettings, closeSettings, showSection } from './lib/settings.mjs';
import { launch, sshProfile, startSshd, waitFor, withDirectory, writeConfig } from './lib/harness.mjs';

// BARTIZAN_RIG_DISPLAY selects the Ozone platform, such as wayland on a Wayland desktop.
const display = process.env.BARTIZAN_RIG_DISPLAY || 'x11';

await withDirectory('graphics', async (directory, cleanup) => {
  const sshd = await startSshd(directory); cleanup(sshd.stop);
  const profiles = Array.from({ length: 9 }, (_, i) => `rapid-${i}`);
  const config = await writeConfig(directory, {
    ...Object.fromEntries(profiles.map(id => [id, sshProfile(sshd)])), fixture: sshProfile(sshd),
    enabled: { ...sshProfile(sshd), terminal: { webgl: true } }, disabled: { ...sshProfile(sshd), terminal: { webgl: false } },
  });
  const app = await launch(directory, config, { args: [`--ozone-platform=${display}`] }); cleanup(app.close);
  const { application, page, api, state, waitState, errors } = app;
  let logs = '';
  application.process().stderr.on('data', data => { logs += data; });
  const logged = event => waitFor(() => logs.includes(`"event":"${event}"`), `${event} to be logged`);
  const warnings = [];
  page.on('console', message => { if (message.text().includes('Too many active WebGL contexts')) warnings.push(message.text()); });

  const connection = await api('connect', { profileId: 'fixture' });
  const first = (await waitState(s => s.terminals[0]?.status === 'connected', 'connection')).terminals[0].id;
  const second = await api('newTerminal', connection);
  await app.chooseConnection(connection);
  const select = id => page.locator(`[data-kind="terminal"][data-id="${id}"]`).click();
  const canvasSelector = '.terminal-surface:not([hidden]) .xterm-screen > canvas:not(.xterm-link-layer)';
  const canvas = page.locator(canvasSelector);
  await select(first);
  await expect(canvas, 'WebGL is required; set BARTIZAN_RIG_SOFTWARE_GL=1 without a graphics driver').toHaveCount(1);
  // Reproduce a prompt taking focus between the grid resize and the next paint on a blank screen.
  await api('input', first, "printf '\\033[0m\\033[2J\\033[H\\033]2;BLANK_SCREEN\\007'; sleep 600\n");
  await expect(page.locator(`[data-kind="terminal"][data-id="${first}"]`)).toContainText('BLANK_SCREEN');
  await page.locator('.terminal-surface:not([hidden]) textarea').focus();
  const cursorShape = async () => {
    const { x, y } = await canvas.boundingBox();
    return application.evaluate(async ({ BrowserWindow }, [x, y]) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage({ x, y, width: 24, height: 1 });
      const pixels = image.toBitmap();
      const background = pixels.subarray(-4, -1);
      if (pixels.subarray(0, 3).equals(background)) return 'hidden';
      const center = Math.round(pixels.length / 4 / 8) * 4;
      return pixels.subarray(center, center + 3).equals(background) ? 'outline' : 'block';
    }, [Math.round(x), Math.round(y) + 4]);
  };
  await expect.poll(cursorShape).toBe('block');
  await canvas.evaluate(node => {
    new MutationObserver((_, observer) => {
      observer.disconnect();
      document.activeElement.blur();
    }).observe(node, { attributeFilter: ['height'] });
    node.closest('.terminal-host').style.maxHeight = '50%';
  });
  await expect.poll(cursorShape).toBe('outline');
  await canvas.evaluate(node => { node.closest('.terminal-host').style.maxHeight = ''; });
  await api('input', first, '\u0003');
  await select(second);
  await expect(canvas).toHaveCount(1);
  const settingsDialog = await showSection(await openSettings(page), 'Terminal');
  const webgl = settingsDialog.getByRole('switch', { name: 'WebGL Rendering', exact: true });
  await expect(webgl).toBeChecked();
  await webgl.uncheck();
  await expect.poll(async () => (await state()).settings.terminal.webgl).toBe(false);
  await closeSettings(page);
  await expect(canvas).toHaveCount(0);
  await select(first);
  await expect(canvas).toHaveCount(0);
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toBeVisible();
  await api('input', first, "echo DOM_RENDERING_OK\n");
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toContainText('DOM_RENDERING_OK');
  await api('settings', { terminal: { webgl: true } });
  await expect(canvas).toHaveCount(1);

  for (const enabled of [true, false]) {
    await api('settings', { terminal: { webgl: !enabled } });
    const override = await api('connect', { profileId: enabled ? 'enabled' : 'disabled' });
    const connected = await waitState(s => s.terminals.some(t => t.connectionId === override && t.status === 'connected'));
    await app.chooseConnection(override);
    await select(connected.terminals.find(t => t.connectionId === override).id);
    if (!enabled) await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toBeVisible();
    await expect(canvas).toHaveCount(enabled ? 1 : 0);
    await api('settings', { terminal: { webgl: enabled } });
    await api('settings', { terminal: { webgl: !enabled } });
    await expect(canvas).toHaveCount(enabled ? 1 : 0);
    await api('disconnect', override);
    await api('removeConnection', override);
  }
  await api('settings', { terminal: { webgl: true } });
  await app.chooseConnection(connection);
  await select(first);
  await expect(canvas).toHaveCount(1);
  await expect(page.locator('#error-count')).toBeHidden();
  console.log('WebGL toggles live, inherited terminals follow global settings, and explicit profile values override them without errors.');
  // A full screen exercises character measurement when switching renderers, including styled and wide characters.
  await api('input', first, "printf '\\033[2J\\033[H'; printf '%30000s' '' | tr ' ' X; printf '\\033[1;3mλ界\\033[0m\\033]2;GRAPHICS_FULL_SCREEN\\007'; sleep 600\n");
  await expect(page.locator(`[data-kind="terminal"][data-id="${first}"]`)).toContainText('GRAPHICS_FULL_SCREEN');
  const browser = await api('newBrowser', connection);
  await select(second);
  await expect(canvas).toHaveCount(1);
  await select(first);
  await canvas.evaluate(node => { window.fullContext = node.getContext('webgl2'); });
  await page.evaluate(() => {
    window.widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    window.measurements = 0;
    window.hiddenMeasurements = 0;
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      ...window.widthDescriptor,
      get() {
        if (this.classList.contains('xterm-char-measure-element') && this.closest('.terminal-surface')) {
          window.measurements++;
          if (this.closest('.terminal-surface[hidden]')) window.hiddenMeasurements++;
        }
        return window.widthDescriptor.get.call(this);
      },
    });
  });
  const connections = [];
  try {
    for (const programmatic of [false, true]) for (const target of [
      page.locator(`[data-kind="terminal"][data-id="${second}"]`),
      page.locator(`[data-kind="browser"][data-id="${browser}"]`),
      page.locator('.home-button'),
    ]) {
      await app.chooseConnection(connection);
      await select(first);
      await page.locator('.terminal-surface:not([hidden]) textarea').focus();
      assert.ok(await canvas.evaluate(node => node.getContext('webgl2') === window.fullContext));
      if (programmatic) await target.evaluate(node => node.click());
      else await target.click();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.evaluate(() => window.measurements), 0, 'Switching away from a WebGL terminal measures characters');
      assert.equal(await page.evaluate(() => !window.fullContext.isContextLost()), true);
    }
    await app.chooseConnection(connection);
    await select(first);
    await api('input', first, '\u0003');
    await expect(page.locator('#error-count')).toBeHidden();
    console.log('Full terminals switch to terminals, browser sessions, and Home without measuring characters or losing WebGL.');

    for (const profileId of profiles) {
      const id = await api('connect', { profileId });
      connections.push(id);
      await page.locator(`.connection-chip[data-id="${id}"] .connection-titles`).evaluate(node => node.click());
      await expect(canvas).toHaveCount(1);
      assert.ok(await canvas.evaluate(node => node.getContext('webgl2') === window.fullContext));
    }
    await waitState(s => connections.every(id => s.terminals.some(t => t.connectionId === id && t.status === 'connected')));
    await expect(page.locator('.terminal-surface[hidden] .xterm-screen > canvas')).toHaveCount(0);
    await app.recordOutput();
    await api('input', first, "printf '%6500s' '' | tr ' ' X; echo HIDDEN_$((6*7))\n");
    await waitFor(async () => (await app.output(first)).includes('HIDDEN_42'), 'output while hidden');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.hiddenMeasurements), 0);
  } finally {
    await page.evaluate(() => {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', window.widthDescriptor);
      delete window.widthDescriptor;
    });
  }
  for (const id of connections.reverse()) {
    await api('disconnect', id);
    await api('removeConnection', id);
  }
  await app.chooseConnection(connection);
  await select(first);
  assert.ok(await canvas.evaluate(node => node.getContext('webgl2') === window.fullContext));
  assert.deepEqual(warnings, []);
  await expect(page.locator('#error-count')).toBeHidden();
  console.log('Rapid connection switches share one WebGL context, and hidden output needs no character measurements.');

  await select(second);
  await expect(canvas).toHaveCount(1);
  await select(first);
  await expect(canvas).toHaveCount(1);
  await api('settings', { terminal: { webgl: false } });
  await expect(page.locator('.terminal-surface .xterm-screen > canvas:not(.xterm-link-layer)')).toHaveCount(0);
  assert.ok(await page.evaluate(() => window.fullContext.isContextLost()));
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toContainText('HIDDEN_42');
  await select(second);
  await api('input', second, "echo DOM_SPACING_OK\n");
  const rows = page.locator('.terminal-surface:not([hidden]) .xterm-rows');
  await expect(rows).toContainText('DOM_SPACING_OK');
  assert.ok(Math.abs(await rows.evaluate(node => parseFloat(node.style.letterSpacing))) < 1, 'DOM letter spacing is measured');
  await api('settings', { terminal: { webgl: true } });
  await expect(canvas).toHaveCount(1);
  console.log('A terminal that leaves WebGL while hidden draws through the DOM renderer with measured letter spacing.');

  await select(first);
  await expect(canvas).toHaveCount(1);
  await canvas.evaluate(node => {
    const extension = node.getContext('webgl2').getExtension('WEBGL_lose_context');
    node.addEventListener('webglcontextlost', () => setTimeout(() => extension.restoreContext(), 50), { once: true });
    extension.loseContext();
  });
  await logged('terminal-restored');
  await expect(page.locator('#error-count')).toBeHidden();
  await expect(canvas).toHaveCount(1);
  await canvas.evaluate(node => node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await expect(canvas).toHaveCount(0, { timeout: 6000 });
  await logged('terminal-lost');
  await logged('terminal-fallback');
  await expect(page.locator('#error-count')).toHaveText('1');
  const inspectErrors = async check => {
    await page.getByRole('button', { name: 'Errors', exact: true }).click();
    const panel = (await app.modal()).locator('#errors-dialog');
    await expect(panel).toBeVisible();
    await check(panel);
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
  };
  await api('reportError', { source: 'rig', message: 'Backend event' });
  await inspectErrors(async panel => {
    await expect(panel.locator('.error-current .error-row')).toHaveCount(1);
    await expect(panel.locator('.error-current .error-row')).toHaveAttribute('data-terminal-id', first);
    await expect(panel.locator('.error-current')).toContainText('WebGL rendering is disabled for');
    await expect(panel.locator('.error-history')).toContainText('Backend event');
    await panel.getByRole('button', { name: 'Clear History', exact: true }).click();
    await expect(panel.locator('.error-history')).toBeHidden();
    await expect(panel.locator('.error-current .error-row')).toHaveCount(1);
  });
  assert.deepEqual((await state()).connections.map(item => [item.id, item.status]), [[connection, 'connected']]);
  await api('input', first, "printf '\\nGRAPHICS_RECOVERY_OK\\n'\n");
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toContainText('GRAPHICS_RECOVERY_OK');
  await select(second);
  await select(first);
  await expect(canvas).toHaveCount(1);
  await expect(page.locator('#error-count')).toBeHidden();
  console.log('A restored context keeps WebGL; a lost one falls back to the DOM renderer until the terminal is shown again.');

  const closed = await api('newTerminal', connection);
  await select(closed);
  await expect(canvas).toHaveCount(1);
  await canvas.evaluate(node => node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await expect(page.locator('#error-count')).toHaveText('1');
  await api('closeTerminal', closed);
  await expect(page.locator('#error-count')).toBeHidden();
  await select(first);
  await expect(canvas).toHaveCount(1);
  // Switching away from a lost context before its restore timeout drops it so returning starts a fresh renderer.
  await canvas.evaluate(node => node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await expect(page.locator('#error-count')).toHaveText('1');
  await expect(page.locator('.connection-chip .connection-alert')).toBeVisible();
  await select(second);
  await select(first);
  await expect(canvas).toHaveCount(1);
  await expect.poll(() => canvas.evaluate(node => !node.getContext('webgl2').isContextLost())).toBe(true);
  await expect(page.locator('#error-count')).toBeHidden();
  await canvas.evaluate(node => node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await expect(page.locator('#error-count')).toHaveText('1');
  await select(second);
  await expect(canvas).toHaveCount(1);
  await canvas.evaluate(node => node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await expect(page.locator('#error-count')).toHaveText('2');
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      if (args[0] === 'webgl2') {
        HTMLCanvasElement.prototype.getContext = original;
        return null;
      }
      return original.apply(this, args);
    };
  });
  await select(first);
  await expect(page.locator('.terminal-surface:not([hidden]) .xterm-rows')).toBeVisible();
  await expect(page.locator('#error-count')).toHaveText('1');
  await inspectErrors(async panel => {
    const current = panel.locator('.error-current .error-row');
    await expect(current).toHaveCount(1);
    await expect(current.locator('.error-label')).toHaveText('App');
    await expect(current.locator('.error-text')).toHaveText('WebGL rendering is disabled.');
    assert.equal(await current.getAttribute('data-terminal-id'), null);
  });
  await select(second);
  await expect(canvas).toHaveCount(0);
  await expect(page.locator('#error-count')).toHaveText('1');
  await api('settings', { terminal: { webgl: false } });
  await expect(page.locator('#error-count')).toBeHidden();
  await api('settings', { terminal: { webgl: true } });
  await expect(page.locator('#error-count')).toHaveText('1');
  console.log('Graphics errors persist through backend updates and history clearing, resolve per terminal, and collapse to one global failure.');


  // A renderer crash must not end the SSH connection or its remote shells. The Playwright page stays crashed after the
  // window reloads, so the rig reaches the new renderer through the main process.
  const inWindow = script => application.evaluate(({ BrowserWindow }, script) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(script), script);
  await application.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    globalThis.rigReloaded = false;
    contents.once('did-finish-load', () => { globalThis.rigReloaded = true; });
    process.kill(contents.getOSProcessId(), 'SIGKILL');
  });
  await logged('renderer-process-gone');
  await waitFor(() => application.evaluate(() => globalThis.rigReloaded), 'reload after the crash');
  assert.deepEqual((await waitState(s => s.terminals.length === 2)).connections.map(item => [item.id, item.status]), [[connection, 'connected']]);
  // The reloaded window opens on Connect, so the connection is chosen before its terminal.
  const chip = `.connection-chip[data-id=${JSON.stringify(connection)}] .connection-titles`;
  await waitFor(() => inWindow(`!!document.querySelector('${chip}')`), 'connections after the reload');
  await inWindow(`(async () => {
    window.recovered = '';
    window.bartizan.onEvent(event => { if (event.type === 'data') window.recovered += event.data; });
    document.querySelector('${chip}').click();
    await new Promise(resolve => requestAnimationFrame(resolve));
    document.querySelector('[data-kind="terminal"][data-id=${JSON.stringify(first)}]').click();
    window.bartizan.input(${JSON.stringify(first)}, 'echo RENDERER_RECOVERY_OK\\n');
  })()`);
  await waitFor(async () => (await inWindow('window.recovered')).includes('RENDERER_RECOVERY_OK'), 'terminal output after the crash');
  await waitFor(async () => await inWindow(`document.querySelectorAll('${canvasSelector}').length`) === 1, 'WebGL after the crash');

  await waitFor(async () => await inWindow(`document.querySelector('#error-count').hidden`), 'graphics errors cleared after reload');

  const diagnostics = logs.split('\n').filter(line => line.startsWith('[graphics] ')).map(line => JSON.parse(line.slice('[graphics] '.length)));
  assert.ok(diagnostics.some(entry => entry.event === 'renderer-process-gone' && typeof entry.exitCode === 'number' && entry.reason));
  assert.ok(diagnostics.every(entry => entry.time && entry.requestedDisplay === display));
  assert.ok(!JSON.stringify(diagnostics).includes('RECOVERY_OK'));
  assert.deepEqual(errors, []);
  console.log(`${display}: a renderer crash reloads the window and keeps the SSH session; graphics logs carry no terminal content.`);
});
