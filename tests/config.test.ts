import { writeProfiles } from './config-fixture';
import childProcess, { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { configurationDirectory, ensureConfiguration, loadCatalog, merge, resolveSpec, specSchema, redactSpec, readSecret, secretSchema } from '../src/core/config';
import { sshArgs, preflight } from '../src/core/ssh';
import { builtins, defaultSettings } from '../src/shared';

test('defaults, profile overrides and cleared lists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { test: 'host: example.invalid\nusername: test\nport: 22\n' }, 'port: 2222\nauth:\n  identity_files: [key]\n');
    const c = await loadCatalog(dir);
    assert.equal(c.defaults.port, 2222);
    assert.equal(c.defaults.auth?.identity_files?.[0], join(dir, 'key'));
    const s = resolveSpec(c, 'test', { auth: { identity_files: [] } });
    assert.equal(s.port, 22);
    assert.deepEqual(s.auth?.identity_files, []);
  } finally { rmSync(dir, { recursive: true }); }
});
test('profile tags normalize and stay outside connection settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, {
      tagged: 'host: example.invalid\nusername: test\ntags: [" Backend ", backend, Team Blue, <b>literal</b>]\n',
      plain: '{}', empty: 'tags: []',
    });
    const catalog = await loadCatalog(dir);
    assert.deepEqual(catalog.profiles.map(p => p.tags), [[], [], ['Backend', 'Team Blue', '<b>literal</b>']]);
    assert.equal(Object.hasOwn(catalog.profiles[2].spec, 'tags'), false);
    const resolved = resolveSpec(catalog, 'tagged', {});
    assert.equal(Object.hasOwn(resolved, 'tags'), false);
    assert.deepEqual(sshArgs(resolved, '/tmp/known_hosts'), sshArgs(resolveSpec({ ...catalog, profiles: catalog.profiles.map(p => ({ ...p, tags: [] })) }, 'tagged', {}), '/tmp/known_hosts'));
    assert.throws(() => specSchema.parse({ tags: ['override'] }));
    for (const tags of [[''], ['  '], ['bad\tlabel'], ['bad\nlabel'], ['bad\u0085label'], ['bad\u009blabel'], [42], 'backend']) {
      writeProfiles(dir, { invalid: `tags: ${JSON.stringify(tags)}` });
      assert.match((await loadCatalog(dir)).warnings!.get('profiles/invalid.yaml')!, /tags/);
    }
    writeFileSync(join(dir, 'defaults.yaml'), 'tags: [global]');
    assert.match((await loadCatalog(dir)).warnings!.get('defaults.yaml')!, /tags/);
  } finally { rmSync(dir, { recursive: true }); }
});
test('reject unknown fields, injected hosts and reserved options', () => {
  for (const input of [{ host: '-oProxyCommand=bad' }, { host: 'a\nb' }, { ssh: { ProxyCommand: 'bad' } }, { ssh: { UserKnownHostsFile: 'bad' } }]) assert.equal(specSchema.safeParse(input).success, false);
});
test('secret variants replace each other and literal secrets never enter previews', () => {
  const s = merge({ auth: { password: { source: 'literal', value: 'secret' } } }, { auth: { password: { source: 'prompt' } } } as any);
  assert.deepEqual(s.auth.password, { source: 'prompt' });
  assert.doesNotMatch(JSON.stringify(redactSpec({ auth: { password: { source: 'literal', value: 'secret' } } })), /secret/);
});
test('SSH preflight respects isolation, authentication and algorithm selection', () => {
  const spec = merge(builtins, { host: 'example.invalid', username: 'test', auth: { method: 'password' as const }, ssh: { Ciphers: 'aes128-ctr' } });
  const args = sshArgs(spec, '/tmp/bartizan test/known_hosts', 12345);
  assert.ok(args.includes('PasswordAuthentication=yes'));
  assert.ok(args.includes('PubkeyAuthentication=no'));
  assert.ok(args.includes('IdentityAgent=none'));
  assert.ok(args.includes('GlobalKnownHostsFile=none'));
  assert.ok(args.includes('Ciphers=aes128-ctr'));
  assert.deepEqual(args.slice(0, 2), ['-F', 'none']);
  preflight(spec, '/tmp/bartizan test/known_hosts');
});

test('malformed YAML never returns a literal credential in diagnostics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { broken: 'auth:\n  password: {source: literal, value: "super-secret" trailing}\n' });
    await assert.rejects(loadCatalog(dir), error => error instanceof Error && !error.message.includes('super-secret') && /broken\.yaml:2:/.test(error.message));
  } finally { rmSync(dir, { recursive: true }); }
});
test('agent paths with spaces and missing selected identities remain explicit', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const method of ['agent', 'auto'] as const) preflight(merge(builtins, { host: 'example.invalid', username: 'test', auth: { method, agent: '/tmp/agent socket' } }), '/tmp/known_hosts');
  const s = merge(builtins, { host: 'example.invalid', username: 'test', auth: { method: 'key' as const, identity_files: ['/nonexistent/bartizan-key'] } });
  const output = execFileSync('ssh', ['-G', ...sshArgs(s, '/tmp/known_hosts')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.doesNotMatch(output, /identityfile ~\//);
});

test('algorithm lists use OpenSSH syntax and an empty list keeps OpenSSH defaults', () => {
  for (const value of ['', 'aes128-ctr', 'aes128-ctr,chacha20-poly1305@openssh.com', '+ssh-rsa', '^aes256-gcm@openssh.com', '-*-cbc']) assert.equal(specSchema.safeParse({ ssh: { Ciphers: value } }).success, true, value);
  for (const value of [['aes128-ctr'], 'a\nb', 'a\rb', 'a\0b']) assert.equal(specSchema.safeParse({ ssh: { Ciphers: value } }).success, false, String(value));
  const args = (Ciphers: string) => sshArgs(merge(builtins, { host: 'example.invalid', ssh: { Ciphers } }), '/tmp/trust');
  assert.ok(args('-*-cbc').includes('Ciphers=-*-cbc'));
  assert.ok(!args('').some(arg => arg.startsWith('Ciphers=')));
  preflight(merge(builtins, { host: 'example.invalid', ssh: { Ciphers: '-*-cbc' } }), '/tmp/trust');
});
test('automatic identity policy constrains selected files and permits agent-only authentication', () => {
  const catalog = { defaults: {}, profiles: [], root: '', settings: defaultSettings };
  const auto = resolveSpec(catalog, undefined, { host: 'example.invalid', username: 'test' });
  assert.ok(sshArgs(auto, '/tmp/trust').includes('IdentitiesOnly=no'));
  auto.auth!.identity_files = ['/tmp/selected-key'];
  assert.ok(sshArgs(auto, '/tmp/trust').includes('IdentitiesOnly=yes'));
});
test('reserved profile IDs are rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-test-'));
  try {
    writeProfiles(dir, { ['__proto__']: 'host: example.invalid' });
    assert.deepEqual((await loadCatalog(dir)).profiles, []);
    assert.ok((await loadCatalog(dir)).warnings!.has('profiles/__proto__.yaml'));
  } finally { rmSync(dir, { recursive: true }); }
});
test('literal path tokens cannot redirect trust storage', async () => {
  const { execFileSync } = await import('node:child_process');
  const s = merge(builtins, { host: 'example.invalid', username: 'test' });
  const output = execFileSync('ssh', ['-G', ...sshArgs(s, '/tmp/100%trust/known_hosts')], { encoding: 'utf8' });
  assert.match(output, /userknownhostsfile \/tmp\/100%trust\/known_hosts/);
  assert.throws(() => sshArgs(s, '/tmp/${HOME}/known_hosts'));
  assert.equal(specSchema.safeParse({ auth: { agent: '$SSH_AUTH_SOCK' } }).success, false);
});

test('literal credentials allow tab and DEL while remaining single-line', () => {
  assert.equal(specSchema.safeParse({ auth: { password: { source: 'literal', value: 'pa\tss\x7f' } } }).success, true);
  assert.equal(specSchema.safeParse({ auth: { password: { source: 'literal', value: 'pa\nss' } } }).success, false);
});

test('all credential sources enforce the OpenSSH UTF-8 response limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-credential-'));
  try {
    for (const value of ['a'.repeat(1023), 'λ'.repeat(511) + 'a', '\u{10400}'.repeat(255) + 'abc']) {
      assert.equal(Buffer.byteLength(value), 1023);
      for (const [candidate, accepted] of [[value, true], [value + 'a', false]] as const) {
        const literal = { source: 'literal' as const, value: candidate };
        const path = join(dir, 'credential'); writeFileSync(path, candidate + '\n', { mode: 0o600 });
        if (accepted) {
          assert.deepEqual(secretSchema.parse(literal), literal);
          assert.equal(readSecret({ source: 'file', path }), candidate);
        } else {
          assert.throws(() => secretSchema.parse(literal), /1023 UTF-8 bytes/);
          assert.throws(() => readSecret({ source: 'file', path }), /1023 UTF-8 bytes/);
        }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('public credential sources retain their identity without literal values', () => {
  const original = { auth: { password: { source: 'literal' as const, value: 'secret' }, passphrase: { source: 'file' as const, path: '/tmp/passphrase' } } };
  const publicSpec = redactSpec(original);
  assert.deepEqual(publicSpec.auth?.password, { source: 'literal' });
  assert.deepEqual(publicSpec.auth?.passphrase, original.auth.passphrase);
  assert.equal(original.auth.password.value, 'secret');
  assert.throws(() => specSchema.parse(publicSpec));
});


test('automatic authentication tries configured passwords before keyboard-interactive prompts', () => {
  for (const source of [{ source: 'literal', value: 'value' }, { source: 'file', path: 'credential' }] as const) {
    const spec = merge(builtins, { host: 'example.invalid', username: 'test', auth: { password: source } });
    assert.ok(sshArgs(spec, '/tmp/trust').includes('PreferredAuthentications=publickey,password,keyboard-interactive'));
  }
  assert.ok(sshArgs(builtins, '/tmp/trust').includes('PreferredAuthentications=publickey,keyboard-interactive,password'));
});
test('disabled host verification cannot read or populate shared trust', () => {
  const args = sshArgs(merge(builtins, { host_keys: { policy: 'off' as const } }), '/tmp/trust');
  assert.ok(args.includes('UserKnownHostsFile="/dev/null"'));
  assert.ok(args.includes('GlobalKnownHostsFile=none'));
  assert.ok(!args.join(' ').includes('/tmp/trust'));
});


test('credential files reject malformed UTF-8 and preserve valid content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-utf8-'));
  const path = join(dir, 'credential');
  try {
    writeFileSync(path, Buffer.from([0x70, 0xe4, 0x73, 0x73]));
    assert.throws(() => readSecret({ source: 'file', path }), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
    writeFileSync(path, '\ufeffλ secret\r\n');
    assert.equal(readSecret({ source: 'file', path }), '\ufeffλ secret');
  } finally { rmSync(dir, { recursive: true }); }
});


test('credential file reads reject special files and bound oversized input', { timeout: 5000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bartizan-file-bounds-'));
  const path = join(dir, 'credential');
  try {
    execFileSync('mkfifo', [path]);
    assert.throws(() => readSecret({ source: 'file', path }), /regular file/);
    assert.throws(() => readSecret({ source: 'file', path: '/dev/zero' }), /regular file/);
    assert.throws(() => readSecret({ source: 'file', path: dir }), /regular file/);
    rmSync(path);
    assert.throws(() => readSecret({ source: 'file', path }), /^Error: Credential file could not be read$/);
    writeFileSync(path, 'x'.repeat(1_000_000));
    assert.throws(() => readSecret({ source: 'file', path }), /1023 UTF-8 bytes/);
    writeFileSync(path, 'x'.repeat(1023) + '\r\n');
    assert.equal(readSecret({ source: 'file', path }), 'x'.repeat(1023));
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
    assert.equal(readFileSync(file, 'utf8'), 'version: 2\n');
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


test('startup splits version 1 once, preserving paths, comments and aliases across files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  t.after(() => rmSync(root, { recursive: true }));
  const target = join(root, 'source'), file = join(root, 'config.yaml');
  symlinkSync(target, file);
  writeFileSync(target, `# team
version: 1
settings:
  appearance: &shade dark
  terminalAppearance: *shade
# shared
defaults:
  port: 2222
  auth: &login
    method: key
    identity_files: [keys/id] # relative
profiles:
  # build
  42: &build
    host: example.invalid
    auth: *login
    tags: [ci]
  another: *build
  # staging: {host: stage.invalid}
`, { mode: 0o640 });
  const catalog = await loadCatalog(root, { startup: true });
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  assert.deepEqual(readdirSync(root).sort(), ['config.yaml', 'defaults.yaml', 'profiles', 'settings.yaml', 'source']);
  assert.deepEqual(parse(read('source')), { version: 2 });
  assert.match(read('source'), /# team/);
  assert.match(read('source'), /# staging/);
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.equal(statSync(join(root, 'profiles/42.yaml')).mode & 0o777, 0o600);
  assert.deepEqual(parse(read('settings.yaml')), { appearance: 'dark', terminalAppearance: 'dark' });
  assert.match(read('settings.yaml'), /\*shade/);
  assert.match(read('defaults.yaml'), /# shared[\s\S]+# relative/);
  assert.match(read('profiles/42.yaml'), /# build/);
  assert.deepEqual(parse(read('profiles/another.yaml')), parse(read('profiles/42.yaml')));
  assert.deepEqual(parse(read('profiles/42.yaml')).auth.identity_files, ['keys/id']);
  assert.equal(resolveSpec(catalog, '42', {}).port, 2222);
  assert.deepEqual(resolveSpec(catalog, 'another', {}).auth?.identity_files, [join(root, 'keys/id')]);
  assert.deepEqual(catalog, await loadCatalog(root, { startup: true }));
});

test('split documents retain the YAML version used by merge keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'config.yaml'), `%YAML 1.1
---
version: 1
defaults: &shared {port: 2222}
profiles: {work: {<<: *shared, host: example.invalid}} # Work connections
`);
  const catalog = await loadCatalog(root, { startup: true });
  assert.equal(catalog.profiles[0].spec.port, 2222);
  assert.match(readFileSync(join(root, 'config.yaml'), 'utf8'), /# Work connections/);
  assert.deepEqual(catalog, await loadCatalog(root));
});

test('invalid sources and existing split files prevent conversion before any output', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, 'config.yaml');
  for (const source of ['version: 1\nprofiles: [', 'version: 99', 'version: 1\nprofiles: {bad.id: {}}', 'version: 1\nprofiles: {__proto__: {}, work: {}}',
    'version: 1\nsettings: {theme: tabs}\ndefaults: {auth: {password: {source: file, value: private}}}']) {
    writeFileSync(file, source);
    await assert.rejects(loadCatalog(root, { startup: true }), error => error instanceof Error && error.message.includes(file) && !error.message.includes('private'));
    assert.equal(readFileSync(file, 'utf8'), source);
    assert.deepEqual(readdirSync(root), ['config.yaml']);
  }
  const source = 'version: 1\nsettings: {theme: tabs}\nprofiles: {work: {}}\n';
  writeFileSync(file, source);
  mkdirSync(join(root, 'profiles'));
  const profile = join(root, 'profiles/work.yaml');
  writeFileSync(profile, 'host: example.invalid');
  await assert.rejects(loadCatalog(root, { startup: true }), /Existing configuration file .*work\.yaml/);
  assert.equal(readFileSync(file, 'utf8'), source);
  assert.equal(readFileSync(profile, 'utf8'), 'host: example.invalid');
  assert.deepEqual(readdirSync(root).sort(), ['config.yaml', 'profiles']);
});

test('a failed profile write leaves the version 1 file intact', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-config-'));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, 'config.yaml');
  const source = `version: 1\nsettings: {theme: tabs}\nprofiles: {${'a'.repeat(300)}: {}}\n`;
  writeFileSync(file, source);
  await assert.rejects(loadCatalog(root, { startup: true }), { code: 'ENAMETOOLONG' });
  assert.equal(readFileSync(file, 'utf8'), source);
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
  const root = configuration(t, { '001': 'auth: {identity_files: [key], agent: socket, password: {source: file, path: secret}}' });
  mkdirSync(join(root, 'profiles/nested.yaml'));
  for (const name of ['nested.yaml/other.yaml', 'scratch.yml', 'backup.yaml~']) writeFileSync(join(root, 'profiles', name), '[');
  const { profiles } = await loadCatalog(root);
  assert.deepEqual(profiles.map(p => p.id), ['001']);
  assert.deepEqual(profiles[0].spec.auth, {
    identity_files: [join(root, 'key')], agent: join(root, 'socket'), password: { source: 'file', path: join(root, 'secret') },
  });
});

test('file errors affect only the invalid setting, list item or profile', async t => {
  const source = `host: example.invalid
port: invalid
tags: [one, 5, two, "", one]
auth:
  password: {source: literal, value: [private-value], extra: true}
  identity_files: [key, null]
ssh: {Compression: true, Unknown: secret}
host_keys: {public_keys: ["ssh-unknown private-key"]}
`;
  const root = configuration(t, { 'bad.id': '{}', broken: 'wrong', first: source, second: source, incomplete: 'host: false' },
    'port: 2222\nauth: {method: auto}\nterminal: {font_size: 1}');
  writeFileSync(join(root, 'settings.yaml'), 'future: true\nterminalWebgl: false\nterminalFontSize: huge');
  const catalog = await loadCatalog(root);
  assert.deepEqual(catalog.profiles.map(p => p.id), ['first', 'incomplete', 'second']);
  assert.equal(catalog.settings.terminalWebgl, false);
  assert.equal(catalog.settings.terminalFontSize, 13);
  for (const profile of catalog.profiles.filter(p => p.id !== 'incomplete')) {
    assert.deepEqual(profile.tags, ['one', 'two']);
    const spec = resolveSpec(catalog, profile.id, {});
    assert.equal(spec.port, 2222);
    assert.equal(spec.auth?.identity_files?.length, 1);
    assert.deepEqual(spec.auth?.password, { source: 'prompt' });
    assert.equal(spec.ssh?.Compression, true);
    assert.ok(sshArgs(spec, 'trust').includes('StrictHostKeyChecking=ask'));
  }
  assert.throws(() => resolveSpec(catalog, 'incomplete', {}), /Host is required/);
  assert.match(catalog.warnings!.get('profiles/first.yaml')!, /host_keys.public_keys.0/);
  assert.match(catalog.warnings!.get('profiles/second.yaml')!, /ssh.Unknown/);
  assert.doesNotMatch([...catalog.warnings!.values()].join(), /private|secret/);
});

test('discarded pins inherit defaults while explicit empty lists clear them', async t => {
  const fingerprint = 'SHA256:' + 'A'.repeat(43);
  const catalog = await loadCatalog(configuration(t, {
    inherit: 'host_keys: {fingerprints: [bad]}',
    mixed: `host_keys: {fingerprints: [bad, "${fingerprint}"], public_keys: [unknown]}`,
    clear: 'host_keys: {fingerprints: [], public_keys: [unknown]}',
  }, `host: example.invalid\nhost_keys: {fingerprints: [${fingerprint}]}`));
  for (const id of ['inherit', 'mixed']) {
    const spec = resolveSpec(catalog, id, {});
    assert.deepEqual(spec.host_keys?.fingerprints, [fingerprint]);
    assert.ok(sshArgs(spec, 'trust').includes('UserKnownHostsFile=none'));
  }
  assert.ok(sshArgs(resolveSpec(catalog, 'clear', {}), 'trust').includes('StrictHostKeyChecking=ask'));
});

test('OpenSSH checks native option values independently of neighboring file errors', async t => {
  const catalog = await loadCatalog(configuration(t, {
    test: 'host: example.invalid\nssh: {ConnectTimeout: invalid, ServerAliveCountMax: 3.5, LogLevel: bogus, Ciphers: unknown, MACs: "-*-etm@openssh.com"}',
  }, 'ssh: {ConnectTimeout: 100000, ServerAliveInterval: 1m30s, ServerAliveCountMax: 1001, LogLevel: DEBUG3}'));
  const spec = resolveSpec(catalog, 'test', {});
  assert.deepEqual(spec.ssh, { ...builtins.ssh, ConnectTimeout: 100000, ServerAliveInterval: '1m30s', ServerAliveCountMax: 1001, LogLevel: 'DEBUG3', MACs: '-*-etm@openssh.com' });
  for (const key of ['ConnectTimeout', 'ServerAliveCountMax', 'LogLevel', 'Ciphers']) assert.ok(catalog.warnings?.get('profiles/test.yaml')?.includes('ssh.' + key));
  preflight(spec, '/dev/null');
});

test('the event loop runs between distinct OpenSSH option checks', async t => {
  let yielded = false;
  setImmediate(() => { yielded = true; });
  await loadCatalog(configuration(t, { a: 'ssh: {ConnectTimeout: 331}', b: 'ssh: {ConnectTimeout: 332}' }));
  assert.equal(yielded, true);
});

test('identical SSH option sets share one client check across profiles and reloads', async t => {
  const check = t.mock.method(childProcess, 'spawn');
  const source = 'ssh: {ConnectTimeout: 42}';
  const root = configuration(t, { first: source, second: source });
  await loadCatalog(root);
  await loadCatalog(root);
  assert.equal(check.mock.callCount(), 1);
  writeProfiles(root, { first: source.replace('42', '43') });
  await loadCatalog(root);
  assert.equal(check.mock.callCount(), 2);
});
