import { writeProfiles } from './config-fixture';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { configurationDirectory, ensureConfiguration, loadCatalog, merge, resolveSpec, specSchema, profileSchema, redactSpec, readSecret, secretSchema } from '../src/core/config';
import { builtins, defaultSettings } from '../src/shared';

test('defaults, profile overrides and cleared lists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { test: 'host: example.invalid\nuser: test\nport: 22\n' }, 'port: 2222\nauth:\n  key_files: [key]\n');
    const c = await loadCatalog(dir);
    assert.equal(c.defaults.port, 2222);
    assert.equal(c.defaults.auth?.key_files?.[0], join(dir, 'key'));
    const s = resolveSpec(c, 'test', { auth: { key_files: [] } });
    assert.equal(s.port, 22);
    assert.deepEqual(s.auth?.key_files, []);
  } finally { rmSync(dir, { recursive: true }); }
});
test('profile tags normalize and stay outside connection settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, {
      tagged: 'host: example.invalid\nuser: test\ntags: [" Backend ", "backend", "Team Blue", "<b>literal</b>"]\n',
      plain: '', empty: 'tags: []',
    });
    const catalog = await loadCatalog(dir);
    assert.deepEqual(catalog.profiles.map(p => p.tags), [[], [], ['Backend', 'Team Blue', '<b>literal</b>']]);
    assert.equal(Object.hasOwn(catalog.profiles[2].spec, 'tags'), false);
    const resolved = resolveSpec(catalog, 'tagged', {});
    assert.equal(Object.hasOwn(resolved, 'tags'), false);
    assert.deepEqual(specSchema.parse({ tags: ['override'] }), {});
    for (const tags of [[''], ['  '], ['bad\tlabel'], ['bad\nlabel'], ['bad\u0085label'], ['bad\u009blabel'], [42], 'backend']) {
      writeProfiles(dir, { invalid: `tags: ${JSON.stringify(tags)}` });
      await assert.rejects(loadCatalog(dir), /invalid\.yaml/);
    }
  } finally { rmSync(dir, { recursive: true }); }
});
test('reject injected hosts and strip unknown SSH options', () => {
  for (const host of ['-oProxyCommand=bad', 'a\nb']) assert.equal(specSchema.safeParse({ host }).success, false);
  assert.deepEqual(specSchema.parse({ ssh: { ProxyCommand: 'bad', UserKnownHostsFile: 'bad' } }), { ssh: {} });
  assert.equal(specSchema.parse({ name: 'x'.repeat(5000) }).name?.length, 5000);
});
test('secret variants replace each other and literal secrets never enter previews', () => {
  const s = merge({ auth: { password: { literal: 'secret' } } }, { auth: { password: 'prompt' } } as any);
  assert.deepEqual(s.auth.password, 'prompt');
  assert.doesNotMatch(JSON.stringify(redactSpec({ auth: { password: { literal: 'secret' } } })), /secret/);
});
test('malformed YAML never returns a literal credential in diagnostics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { broken: 'auth:\n  password: {literal: "super-secret" trailing}\n' });
    await assert.rejects(loadCatalog(dir), error => error instanceof Error && !error.message.includes('super-secret') && /broken\.yaml:2:/.test(error.message));
  } finally { rmSync(dir, { recursive: true }); }
});
test('reserved profile IDs are rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { ['__proto__']: 'host: example.invalid' });
    await assert.rejects(loadCatalog(dir), /Invalid profile ID/);
  } finally { rmSync(dir, { recursive: true }); }
});
test('agent paths reject environment expansion', () => {
  assert.equal(specSchema.safeParse({ auth: { agent: '$SSH_AUTH_SOCK' } }).success, false);
});

test('literal credentials allow tab and DEL while remaining single-line', () => {
  assert.equal(specSchema.safeParse({ auth: { password: { literal: 'pa\tss\x7f' } } }).success, true);
  assert.equal(specSchema.safeParse({ auth: { password: { literal: 'pa\nss' } } }).success, false);
});

test('public credential sources retain their identity without literal values', () => {
  const original = { auth: { password: { literal: 'secret' }, passphrase: { file: '/tmp/passphrase' } } };
  const publicSpec = redactSpec(original);
  assert.deepEqual(publicSpec.auth?.password, { literal: true });
  assert.deepEqual(publicSpec.auth?.passphrase, original.auth.passphrase);
  assert.equal(original.auth.password.literal, 'secret');
  assert.throws(() => specSchema.parse(publicSpec));
});


test('credential files reject malformed UTF-8 and preserve valid content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-utf8-'));
  const path = join(dir, 'credential');
  try {
    writeFileSync(path, Buffer.from([0x70, 0xe4, 0x73, 0x73]));
    assert.throws(() => readSecret({ file: path }), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
    writeFileSync(path, '\ufeffλ secret\r\n');
    assert.equal(readSecret({ file: path }), '\ufeffλ secret');
  } finally { rmSync(dir, { recursive: true }); }
});


test('credential file reads reject special files', { timeout: 5000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-file-bounds-'));
  const path = join(dir, 'credential');
  try {
    execFileSync('mkfifo', [path]);
    assert.throws(() => readSecret({ file: path }), /regular file/);
    assert.throws(() => readSecret({ file: '/dev/zero' }), /regular file/);
    assert.throws(() => readSecret({ file: dir }), /regular file/);
    rmSync(path);
    assert.throws(() => readSecret({ file: path }), /^Error: Credential file could not be read$/);
  } finally { rmSync(dir, { recursive: true }); }
});


test('configuration arguments select one path relative to the launching directory', () => {
  const cwd = join(tmpdir(), 'config-arguments'), fallback = join(cwd, 'config');
  assert.equal(configurationDirectory(['--config', 'custom'], cwd, fallback), join(cwd, 'custom'));
  assert.equal(configurationDirectory([], cwd, fallback), fallback);
  assert.equal(configurationDirectory(['.', '--use-gl=angle', '--config=~/settings'], cwd, fallback), join(homedir(), 'settings'));
  assert.throws(() => configurationDirectory(['--config=a', '--config=b'], cwd, fallback), /only be specified once/);
  for (const args of [['--config'], ['--config='], ['--config', '--other']]) assert.throws(() => configurationDirectory(args, cwd, fallback), /requires a directory path/);
});

test('startup creates a private empty configuration and preserves existing content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  try {
    const root = join(dir, 'nested'), file = join(root, 'config.yaml');
    const fresh = await loadCatalog(root, { startup: true });
    assert.deepEqual(fresh.profiles, []);
    assert.deepEqual(fresh.settings, defaultSettings);
    assert.deepEqual(readdirSync(root), ['config.yaml']);
    assert.equal(readFileSync(file, 'utf8'), 'version: 4\n');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, 'invalid input');
    ensureConfiguration(root);
    assert.equal(readFileSync(file, 'utf8'), 'invalid input');
    await assert.rejects(loadCatalog(root));
    const parent = join(dir, 'not-a-directory');
    writeFileSync(parent, 'preserved');
    assert.throws(() => ensureConfiguration(parent));
    assert.equal(readFileSync(parent, 'utf8'), 'preserved');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('configuration reads reject special files and malformed UTF-8', { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-config-bounds-'));
  const path = join(dir, 'config.yaml');
  try {
    execFileSync('mkfifo', [path]);
    await assert.rejects(loadCatalog(dir), /regular file/);
    rmSync(path);
    writeFileSync(path, Buffer.from([0xe4]));
    await assert.rejects(loadCatalog(dir), /not valid UTF-8/);
  } finally { rmSync(dir, { recursive: true }); }
});

function configuration(t: import('node:test').TestContext, profiles: Record<string, string>, defaults?: string) {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeProfiles(root, profiles, defaults);
  return root;
}

test('discovery reads direct .yaml profiles and resolves paths against the root', async t => {
  const root = configuration(t, { '001': 'auth:\n  key_files: [key]\n  agent: socket\n  password: {file: secret}' });
  mkdirSync(join(root, 'profiles/nested.yaml'));
  for (const name of ['nested.yaml/other.yaml', 'scratch.txt', 'backup.yaml~']) writeFileSync(join(root, 'profiles', name), '[');
  const { profiles } = await loadCatalog(root);
  assert.deepEqual(profiles.map(p => p.id), ['001']);
  assert.deepEqual(profiles[0].spec.auth, {
    key_files: [join(root, 'key')], agent: join(root, 'socket'), password: { file: join(root, 'secret') },
  });
});

test('startup loads independent files and reports each rejected file without values', async t => {
  const root = configuration(t, {
    broken: 'port: "private"',
    invalid: 'trust:\n  pinned: ["bad"]',
    kept: 'host: example.invalid\nunknown: true',
  }, 'port: 2222');
  writeFileSync(join(root, 'settings.yaml'), 'ui: {color_mode: dark}\nterminal: {font_size: "large"}');
  const errors: string[] = [];
  const catalog = await loadCatalog(root, { startup: true, onError: message => errors.push(message) });
  assert.deepEqual(catalog.settings, defaultSettings);
  assert.deepEqual(catalog.profiles.map(p => p.id), ['kept']);
  assert.equal(resolveSpec(catalog, 'kept', {}).port, 2222);
  assert.equal(errors.length, 3);
  for (const name of ['settings', 'invalid', 'broken']) assert.ok(errors.some(message => message.includes(name + '.yaml')));
  assert.doesNotMatch(errors.join(), /private|large/);
  await assert.rejects(loadCatalog(root), /settings\.yaml/);
});

test('settings and connection defaults are disjoint, and null restores built-ins across layers', async t => {
  const root = configuration(t, { work: `
host: example.invalid
user: null
port: null
auth: {method: null, agent: null, password: null, key_files: []}
trust: {on_unknown: null}
ssh: {tcp_timeout: null, compression: null}
terminal: {scrollback: null, color_mode: dark}
remote_sessions: null
` }, `
host: ignored.invalid
name: Ignored
user: deploy
port: 2200
auth: {method: password, agent: false, password: {literal: private}, key_files: [key]}
trust: {on_unknown: ignore}
ssh: {tcp_timeout: 8, compression: true, forward_agent: true}
terminal: {font_size: 17}
remote_sessions: true
`);
  writeFileSync(join(root, 'settings.yaml'), 'terminal: {scrollback: 0, color_mode: light, future: true}\nremote_sessions: false\nport: 12\n');
  const catalog = await loadCatalog(root);
  const direct = resolveSpec(catalog, undefined, { host: 'example.invalid' });
  assert.equal(direct.port, 2200);
  assert.equal(direct.name, undefined);
  assert.equal(direct.terminal?.font_size, 13);
  assert.equal(direct.terminal?.scrollback, 0);
  assert.equal(direct.remote_sessions, false);
  assert.equal(catalog.settings.terminal.color_mode, 'light');
  assert.throws(() => resolveSpec(catalog, undefined, {}), /Host is required/);
  const spec = resolveSpec(catalog, 'work', {});
  assert.deepEqual(spec, { ...builtins, host: 'example.invalid', ssh: { ...builtins.ssh, forward_agent: true } });
  assert.equal(resolveSpec(catalog, 'work', { ssh: { forward_agent: null } }).ssh?.forward_agent, false);
});

test('credentials allow unknown fields but never two sources', () => {
  assert.deepEqual(secretSchema.parse({ file: 'path', future: true }), { file: 'path' });
  assert.throws(() => secretSchema.parse({ file: 'path', literal: 'hidden' }));
});

test('saved tabs require a known default, valid destinations, and one application source', () => {
  for (const profile of [
    { default_tab: 'missing' },
    { default_tab: 'constructor', tabs: {} },
    { tabs: { test: { type: 'application' } } },
    { tabs: { test: { type: 'application', builtin: 't3', url: 'https://example.invalid/' } } },
    { tabs: { test: { type: 'browser', url: 'file:///test' } } },
    { tabs: { test: { type: 'application', url: 'https://user:password@example.invalid/' } } },
    { tabs: { test: { type: 'vnc', port: 0 } } },
    { tabs: { test: { type: 'vnc', password: { literal: 'secret', file: 'password' } } } },
    { tabs: { test: { type: 'terminal', reconnect: 'always' } } },
  ]) assert.equal(profileSchema.safeParse(profile).success, false);
});
