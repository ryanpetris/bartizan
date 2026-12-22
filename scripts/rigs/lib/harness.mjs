import { stringify } from 'yaml';
import { _electron } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

export const graphicsArgs = process.env.BARTIZAN_RIG_SOFTWARE_GL === '1' ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : [];

/** Runs a rig body with a temporary directory that is removed afterwards, along with everything registered through `cleanup`. */
export async function withDirectory(name, body) {
  const directory = await mkdtemp(join(tmpdir(), `bartizan-${name}-`));
  const cleanups = [];
  try { await body(directory, callback => cleanups.push(callback)); }
  finally {
    for (const callback of cleanups.reverse()) await callback();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function freePort(host = '127.0.0.1') {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function waitFor(check, message = 'condition', timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * The modal overlay beside `page`, where dialogs draw over the pages: a window of its own, which the page replaces when
 * it reloads. The page shows its interface once its overlay has opened, and the newest overlay is the page's.
 */
export async function modalOf(page) {
  await page.locator('.main').waitFor({ state: 'attached' });
  return waitFor(async () => {
    for (const candidate of page.context().pages().reverse())
      if (candidate !== page && !candidate.isClosed() && await candidate.evaluate(() => document.documentElement.classList.contains('overlay-modal')).catch(() => false)) return candidate;
  }, 'the modal overlay');
}

/** The popup overlay beside `page`, where menus draw over the pages; the newest is the page's, as with `modalOf`. */
export async function popupOf(page) {
  await page.locator('.main').waitFor({ state: 'attached' });
  return waitFor(async () => {
    for (const candidate of page.context().pages().reverse())
      if (candidate !== page && !candidate.isClosed() && await candidate.evaluate(() => document.documentElement.classList.contains('overlay-popup')).catch(() => false)) return candidate;
  }, 'the popup overlay');
}
/** The tooltip overlay beside `page`, where tooltips draw over the pages; the newest is the page's, as with `modalOf`. */
export async function tooltipOf(page) {
  await page.locator('.main').waitFor({ state: 'attached' });
  return waitFor(async () => {
    for (const candidate of page.context().pages().reverse())
      if (candidate !== page && !candidate.isClosed() && await candidate.evaluate(() => document.documentElement.classList.contains('overlay-tooltip')).catch(() => false)) return candidate;
  }, 'the tooltip overlay');
}
/**
 * Reads and chooses the items of the menu open in `popup()`'s document. `level` is the submenu's depth. Items read as
 * their labels, `-` for a separator, with ` (disabled)` after a disabled one.
 */
export function menuHelpers(popup) {
  const read = async (level = 0) => (await popup()).evaluate(level => {
    const menu = document.querySelectorAll('.menu')[level];
    return menu && [...menu.children].map(item => item.getAttribute('role') === 'separator' ? '-' : `${item.querySelector('.menu-label').textContent}${item.getAttribute('aria-disabled') === 'true' ? ' (disabled)' : ''}`);
  }, level).catch(() => undefined);
  const item = async (label, level = 0) => {
    const document = await popup();
    return document.locator('.menu').nth(level).locator(':scope > [role^="menuitem"]').filter({ has: document.locator('.menu-label').getByText(label, { exact: true }) });
  };
  return {
    /** The open menu's items, or nothing while none is open. */
    labels: read,
    /** Waits for a menu to open and returns its items. */
    shown: (level = 0) => waitFor(() => read(level), 'a menu'),
    /** Whether a menu is open. */
    open: async () => Boolean(await read()),
    item,
    /** Closes the open menu with Escape, if one is open. */
    close: async () => {
      if (!await read()) return;
      await (await popup()).keyboard.press('Escape');
      await waitFor(async () => !await read(), 'the menu to close');
    },
    /** Clicks an item of the open menu. */
    choose: async (label, level = 0) => (await item(label, level)).click(),
    /** Clicks the item of the open menu that takes browser session color `color`. */
    chooseColor: async (color, level = 0) => (await popup()).locator('.menu').nth(level).locator(`:scope > [role^="menuitem"]:has(.menu-icon[data-color="${color}"])`).click(),
    /** The browser session color each item of the open menu takes, or null. */
    colors: async (level = 0) => (await popup()).evaluate(level => [...document.querySelectorAll('.menu')[level].querySelectorAll('[role^="menuitem"]')].map(item => item.querySelector('.menu-icon')?.dataset.color ?? null), level),
    /** The icon each item of the open menu shows, by label. */
    icons: async (level = 0) => (await popup()).evaluate(level => Object.fromEntries([...document.querySelectorAll('.menu')[level].querySelectorAll('[role^="menuitem"]')].map(item => [item.querySelector('.menu-label').textContent, item.querySelector('.menu-icon')?.dataset.icon ?? ''])), level),
  };
}

/** The option list a select has open: in the popup overlay, or in the select's page where it draws its popups itself. */
export async function selectList(select) {
  const owner = select.page();
  return waitFor(async () => {
    for (const candidate of [owner, ...owner.context().pages().reverse()]) {
      const list = candidate.locator('.select-list[role="listbox"]');
      if (!candidate.isClosed() && await list.count().catch(() => 0)) return list;
    }
  }, 'a select list');
}
/** An option of an open list by its value, or by its label as `{ label }`. */
export const optionOf = (list, option) => typeof option === 'string' ? list.locator(`[role="option"][data-value=${JSON.stringify(option)}]`) : list.getByRole('option', { name: option.label, exact: true });
/** Opens a select with the pointer and clicks an option, by its value or by its label as `{ label }`, as `selectOption` takes them. */
export async function chooseOption(select, option) {
  await select.click();
  const list = await selectList(select);
  await optionOf(list, option).click();
  await waitFor(async () => !await list.count().catch(() => 0), 'the select list to close');
}

export const sshdBinary = () => (process.env.PATH ?? '').split(delimiter).concat('/usr/sbin').map(directory => join(directory, 'sshd')).find(existsSync);

/**
 * Starts an isolated sshd for the current user with an ed25519 host key and client identity.
 * `passphrase` protects the identity, `name` names its file, and `config` adds sshd_config lines.
 */
export async function startSshd(directory, { host = '127.0.0.1', passphrase = '', name = 'identity', config = '' } = {}) {
  const binary = sshdBinary();
  if (!binary) throw new Error('This rig requires sshd');
  const port = await freePort(host);
  const hostKey = join(directory, 'host');
  const identity = join(directory, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', passphrase, '-f', identity]);
  await writeFile(join(directory, 'sshd_config'), `Port ${port}\nListenAddress ${host}\nHostKey ${hostKey}\nPidFile ${directory}/sshd.pid\nAuthorizedKeysFile ${identity.replaceAll('%', '%%')}.pub\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowTcpForwarding yes\nLogLevel VERBOSE\n${config}`);
  const child = spawn(binary, ['-D', '-e', '-f', join(directory, 'sshd_config')]);
  let log = '';
  child.stderr.on('data', chunk => { log += chunk; });
  const listening = () => new Promise(resolve => {
    const socket = connect({ host, port }, () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  await waitFor(async () => { if (child.exitCode !== null) throw new Error(log); return listening(); }, 'sshd');
  return { host, port, pid: child.pid, hostKey: `${hostKey}.pub`, identity, log: () => log, stop: () => child.kill() };
}

export const publicKeyOf = file => readFileSync(file, 'utf8').trim().split(' ', 2).join(' ');

export const sshProfile = sshd => ({
  host: sshd.host, port: sshd.port, auth: { method: 'key', key_files: [sshd.identity] }, host_keys: { on_unknown: 'accept-new' },
});

export async function writeConfig(directory, profiles, settings = {}, defaults) {
  const root = join(directory, 'configuration');
  await mkdir(join(root, 'profiles'), { recursive: true });
  await writeFile(join(root, 'config.yaml'), 'version: 3\n');
  await writeFile(join(root, 'settings.yaml'), stringify(settings));
  if (defaults) await writeFile(join(root, 'defaults.yaml'), stringify(defaults));
  for (const [id, profile] of Object.entries(profiles)) await writeFile(join(root, 'profiles', id + '.yaml'), stringify(profile));
  return root;
}

/**
 * Launches the application, with a configuration directory when one is given. State events are recorded in the main process
 * after a reload, so `state()` returns the latest state the renderer received. `errors` collects uncaught page errors.
 */
export async function launch(directory, config, { args = [], env = {}, colorScheme = null, continueOnError = false, beforeReload } = {}) {
  const executable = process.env.BARTIZAN_EXECUTABLE;
  const application = await _electron.launch({
    chromiumSandbox: true, colorScheme, executablePath: executable,
    args: [...(executable ? [] : ['.']), ...graphicsArgs, ...(config ? ['--config', config] : []), ...args],
    env: { ...process.env, BARTIZAN_DATA_DIR: join(directory, 'state'), XDG_CACHE_HOME: join(directory, 'cache'), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || directory, ...env },
  });
  if (continueOnError) {
    execFileSync('xdotool', ['search', '--sync', '--onlyvisible', '--name', '^Configuration failed to load$', 'windowfocus', 'key', 'Right', 'Return'], { timeout: 10000 });
  }
  const page = await application.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => window.bartizan && document.querySelector('#app')?.children.length);
  await application.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const send = contents.send.bind(contents);
    contents.send = (channel, event) => {
      if (event?.type === 'state') globalThis.rigState = event.state;
      return send(channel, event);
    };
  });
  if (beforeReload) {
    try { await beforeReload(page, application); }
    catch (error) { await application.close(); throw error; }
  }
  await page.reload();
  await page.waitForFunction(() => window.bartizan);
  const state = () => application.evaluate(() => globalThis.rigState);
  await waitFor(state, 'initial state');
  const api = (name, ...values) => page.evaluate(({ name, values }) => window.bartizan[name](...values), { name, values });
  const waitState = (predicate, message = 'state') => waitFor(async () => { const current = await state(); return predicate(current) && current; }, message);
  /** Records terminal output in the page; `output(id)` returns what a terminal has printed since. */
  const recordOutput = () => page.evaluate(() => {
    window.rigOutputs = {};
    window.bartizan.onEvent(event => { if (event.type === 'data') window.rigOutputs[event.id] = (window.rigOutputs[event.id] ?? '') + event.data; });
  });
  const output = id => page.evaluate(id => window.rigOutputs[id] ?? '', id);
  /** Chooses a connection on the rail, which brings its items into view; a connection made through the API is not chosen by itself. */
  const chooseConnection = id => page.locator(`.connection-chip[data-id="${id}"] .connection-titles`).click();
  const popup = () => popupOf(page);
  return { application, page, errors, state, api, waitState, recordOutput, output, chooseConnection, modal: () => modalOf(page), popup, menu: menuHelpers(popup), tooltip: () => tooltipOf(page), close: () => application.close() };
}
