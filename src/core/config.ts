import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Document, isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';
import { z } from 'zod';
import { builtins, defaultSettings, normalizeHost, profileIdPattern, usernamePattern, type Settings } from '../shared';
import { settingsSchema, fontSchema, fontSizeSchema } from './settings';
import { writeAtomic } from './files';
import { rejectedOptions } from './ssh';
import { fingerprintPattern, publicKeyFingerprint } from './host-keys';

const text = z.string().max(4096).refine(s => !/[\x00-\x1f\x7f]/.test(s), 'Control characters are not allowed');
export const secretValue = z.string().refine(s => Buffer.byteLength(s, 'utf8') <= 1023, 'Credential must be at most 1023 UTF-8 bytes').refine(s => !/[\0\r\n]/.test(s), 'Credential must be a single line');
const name = text.min(1);
const pathValue = name.refine(s => !s.includes('${') && !s.startsWith('$'), 'Use a literal path');
export const secretSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('prompt') }),
  z.strictObject({ source: z.literal('literal'), value: secretValue }),
  z.strictObject({ source: z.literal('file'), path: pathValue }),
]);
const algorithms = z.string().regex(/^[^\0\r\n]*$/, 'Expected a single line');
const yesNo = z.boolean();
const duration = z.union([z.int().nonnegative(), name]);
export const sshSchema = z.strictObject({
  ConnectTimeout: duration.optional(), ServerAliveInterval: duration.optional(),
  ServerAliveCountMax: z.int().nonnegative().optional(),
  ForwardAgent: yesNo.optional(), Compression: yesNo.optional(),
  TCPKeepAlive: yesNo.optional(), AddressFamily: z.enum(['any', 'inet', 'inet6']).optional(),
  LogLevel: name.optional(),
  KexAlgorithms: algorithms.optional(), Ciphers: algorithms.optional(), MACs: algorithms.optional(),
  HostKeyAlgorithms: algorithms.optional(), PubkeyAcceptedAlgorithms: algorithms.optional(),
});
export const specSchema = z.strictObject({
  label: name.optional(),
  host: name.transform((value, ctx) => {
    const host = normalizeHost(value);
    if (host === undefined) { ctx.addIssue({ code: 'custom', message: 'Invalid host' }); return z.NEVER; }
    return host;
  }).optional(),
  username: text.regex(usernamePattern, 'Invalid username').optional(),
  port: z.number().int().min(1).max(65535).optional(),
  auth: z.strictObject({
    method: z.enum(['auto', 'agent', 'key', 'password', 'keyboard-interactive']).optional(),
    identity_files: z.array(pathValue).optional(),
    agent: pathValue.optional(),
    password: secretSchema.optional(), passphrase: secretSchema.optional(),
  }).optional(),
  host_keys: z.strictObject({ policy: z.enum(['ask', 'strict', 'accept-new', 'off']).optional(), fingerprints: z.array(z.string().regex(fingerprintPattern, 'Expected a SHA256 host key fingerprint')).optional(), public_keys: z.array(z.string().refine(async value => { try { await publicKeyFingerprint(value); return true; } catch { return false; } }, 'Expected a supported plain OpenSSH public key')).optional() }).optional(),
  remote_sessions: z.boolean().optional(),
  terminal: z.strictObject({ webgl: z.boolean().optional(), ligatures: z.boolean().optional(), font: fontSchema.optional(), font_size: fontSizeSchema.optional(), scrollback: z.number().int().min(0).max(100000).optional() }).optional(),
  ssh: sshSchema.optional(),
});
export type Spec = z.infer<typeof specSchema>;
export type Secret = z.infer<typeof secretSchema>;
export type PublicSecret = Exclude<Secret, { source: 'literal' }> | { source: 'literal' };
export type PublicSpec = Omit<Spec, 'auth'> & { auth?: Omit<NonNullable<Spec['auth']>, 'password' | 'passphrase'> & { password?: PublicSecret; passphrase?: PublicSecret } };
export type Profile = { id: string; tags: string[]; spec: Spec };
export type PublicProfile = Omit<Profile, 'spec'> & { spec: PublicSpec };
export type Catalog = { settings: Settings; defaults: Spec; profiles: Profile[]; root: string; warnings?: Map<string, string> };
export const tagsSchema = z.array(text.refine(value => !/[\u0080-\u009f]/.test(value), 'Control characters are not allowed').transform(value => value.trim()).pipe(z.string().min(1))).transform(values => {
  const seen = new Set<string>();
  return values.filter(value => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
});
export const profileIdSchema = name.regex(profileIdPattern, 'Invalid profile ID');
export const profileSchema = specSchema.extend({ tags: tagsSchema.optional() });
const settingsFileSchema = settingsSchema.partial();
const configFile = (root: string) => join(root, 'config.yaml');
const marker = 'version: 2\n';
export const settingsFile = (root: string) => join(root, 'settings.yaml');
export const profileFile = (root: string, id: string) => join(root, 'profiles', id + '.yaml');

export function merge<T>(base: T, patch: Partial<T>): T {
  const result = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    result[key] = value && typeof value === 'object' && !Array.isArray(value) && !('source' in value)
      ? merge((result[key] && typeof result[key] === 'object' ? result[key] : {}) as object, value)
      : structuredClone(value);
  }
  return result as T;
}

function expandPath(path: string, base: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}
export function locate(spec: Spec, root: string): Spec {
  const out = structuredClone(spec);
  if (out.auth?.identity_files) out.auth.identity_files = out.auth.identity_files.map(p => expandPath(p, root));
  if (out.auth?.agent && out.auth.agent !== 'SSH_AUTH_SOCK' && out.auth.agent !== 'none') out.auth.agent = expandPath(out.auth.agent, root);
  for (const s of [out.auth?.password, out.auth?.passphrase]) if (s?.source === 'file') s.path = expandPath(s.path, root);
  return out;
}
/** Reads a configuration as UTF-8 text. */
export function readConfiguration(file: string): string {
  if (!statSync(file).isFile()) throw new Error(`${file}: Configuration must be a regular file`);
  const bytes = readFileSync(file);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`${file}: Configuration is not valid UTF-8`); }
}
/** Parses a YAML configuration; errors report a position without quoting the source. */
export function parseConfiguration(file: string, source = readConfiguration(file)): Document {
  // Keys that become the same object key, such as 1 and "1", are duplicates.
  const document: Document = parseDocument(source, { uniqueKeys: (a, b) => isScalar(a) && isScalar(b) ? String(a.value) === String(b.value) : a === b });
  const problem = document.errors[0] ?? document.warnings[0];
  const position = problem?.linePos?.[0];
  if (problem) throw new Error(`${file}:${position ? `${position.line}:${position.col}:` : ''} Invalid YAML`);
  if (document.contents === null) document.contents = document.createNode({});
  return document;
}

function configurationValues(file: string, document: Document) {
  try { return document.toJS(); }
  catch { throw new Error(`${file}: Invalid YAML`); }
}

/** Only the file loader can discard invalid settings. Editors validate their changes against the strict schemas. */
async function readValues<T>(file: string, document: Document, schema: z.ZodType<T>, ignored: Set<string>): Promise<T> {
  const input = configurationValues(file, document);
  const result = await schema.safeParseAsync(input);
  if (!result.success) {
    const lists = new Map<string, { path: PropertyKey[]; indices: Set<number> }>();
    // Copy each edited mapping so that a YAML alias used elsewhere keeps its own settings.
    const parent = (path: PropertyKey[]) => {
      let node = input;
      for (const part of path.slice(0, -1)) node = node[part] = { ...node[part] };
      return node;
    };
    // Remove unknown fields before discarding a credential that contains them.
    for (const issue of [...result.error.issues].reverse()) {
      const path = [...issue.path];
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          const field = [...path, key];
          delete parent(field)[key];
          ignored.add(field.join('.'));
        }
        continue;
      }
      if (!path.length) throw new Error(`${file}: Invalid configuration`);
      // A credential inherits as a unit when its source, path, or value is invalid.
      if (path.at(-3) === 'auth' && (path.at(-2) === 'password' || path.at(-2) === 'passphrase')) path.pop();
      ignored.add(path.join('.'));
      const last = path.at(-1)!;
      if (typeof last === 'number') {
        path.pop();
        const name = path.join('.');
        if (!lists.has(name)) lists.set(name, { path, indices: new Set() });
        lists.get(name)!.indices.add(last);
      } else delete parent(path)[last];
    }
    for (const { path, indices } of lists.values()) {
      const node = parent(path), key = path.at(-1)!;
      const valid = node[key].filter((_: unknown, i: number) => !indices.has(i));
      // An explicit empty list clears inherited values. An entirely invalid list inherits them.
      if (valid.length) node[key] = valid;
      else delete node[key];
    }
  }
  return result.success ? result.data : schema.parseAsync(input);
}

function recordWarnings(warnings: Map<string, string>, file: string, ignored: Set<string>) {
  if (ignored.size) warnings.set(file, file + ': ' + [...ignored].join(', '));
  else warnings.delete(file);
}

export async function readSettings(file: string, document: Document, warnings: Map<string, string>): Promise<Settings> {
  const ignored = new Set<string>();
  const settings = await readValues(file, document, settingsFileSchema, ignored);
  recordWarnings(warnings, 'settings.yaml', ignored);
  return { ...defaultSettings, ...settings };
}

export async function readSpec<T extends Spec>(file: string, document: Document, schema: z.ZodType<T>, ignored = new Set<string>()) {
  const spec = await readValues(file, document, schema, ignored);
  if (spec.ssh) for (const key of await rejectedOptions(spec.ssh)) {
    ignored.add('ssh.' + key);
    delete spec.ssh[key];
  }
  return spec;
}

export function catalogProfile(root: string, id: string, raw: z.infer<typeof profileSchema>, warnings: Map<string, string>, ignored: Set<string>): Profile {
  recordWarnings(warnings, 'profiles/' + id + '.yaml', ignored);
  const { tags = [], ...spec } = raw;
  return { id, tags, spec: locate(spec, root) };
}

export function requireVersion2(root: string, document = parseConfiguration(configFile(root))) {
  const version = document.get('version');
  if (version === 1) throw new Error(`${configFile(root)}: Restart Bartizan to convert version 1`);
  if (version !== 2 || !isMap(document.contents) || document.contents.items.length !== 1)
    throw new Error(`${configFile(root)}: Invalid configuration or unsupported version`);
}

export async function loadCatalog(root: string, { startup = false } = {}): Promise<Catalog> {
  root = resolve(root);
  if (startup) ensureConfiguration(root);
  const config = configFile(root);
  const document = parseConfiguration(config);
  if (startup && document.get('version') === 1) await splitConfiguration(root, config, document);
  else requireVersion2(root, document);

  const warnings = new Map<string, string>();
  const file = settingsFile(root);
  const settings = lstatSync(file, { throwIfNoEntry: false })
    ? await readSettings(file, parseConfiguration(file), warnings) : { ...defaultSettings };
  const defaultsFile = join(root, 'defaults.yaml');
  let defaults: Spec = {};
  if (lstatSync(defaultsFile, { throwIfNoEntry: false })) {
    const ignored = new Set<string>();
    const document = parseConfiguration(defaultsFile);
    if (isMap(document.contents)) defaults = locate(await readSpec(defaultsFile, document, specSchema, ignored), root);
    else ignored.add('expected a mapping');
    recordWarnings(warnings, 'defaults.yaml', ignored);
  }
  const profiles: Profile[] = [];
  const directory = join(root, 'profiles');
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const { name } = entry;
      if (entry.isDirectory() || !name.endsWith('.yaml')) continue;
      const id = name.slice(0, -5);
      const path = 'profiles/' + name;
      if (!profileIdSchema.safeParse(id).success) {
        warnings.set(path, path + ': invalid profile ID');
        continue;
      }
      const document = parseConfiguration(profileFile(root, id));
      if (!isMap(document.contents)) {
        warnings.set(path, path + ': expected a mapping');
        continue;
      }
      const ignored = new Set<string>();
      const raw = await readSpec(profileFile(root, id), document, profileSchema, ignored);
      profiles.push(catalogProfile(root, id, raw, warnings, ignored));
    }
  }
  profiles.sort((a, b) => a.id.localeCompare(b.id));
  return { settings, defaults, profiles, root, warnings };
}
/** Live controls still follow defaults when their profile is missing or incomplete. */
export function connectionSettings(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
  const profile = profileId ? catalog.profiles.find(p => p.id === profileId) : undefined;
  return merge(merge(merge(builtins, catalog.defaults), profile?.spec ?? {}), patch);
}
/** Drafts and live connections already have validated overrides with absolute paths. */
export function resolveSpec(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
  return validateConnection(catalog, profileId, connectionSettings(catalog, profileId, patch));
}
export function validateConnection(catalog: Catalog, profileId: string | undefined, spec: Spec): Spec {
  if (profileId && !catalog.profiles.some(p => p.id === profileId)) throw new Error('Unknown profile');
  const invalid = (path: string, message: string) => new z.ZodError([{ code: 'custom', path: path.split('.'), message, input: undefined }]);
  if (!spec.host) throw invalid('host', 'Host is required');
  if (spec.auth?.method === 'agent' && spec.auth.agent === 'none') throw invalid('auth.agent', 'Agent authentication requires an agent');
  if (spec.auth?.method === 'key' && !spec.auth.identity_files?.length) throw invalid('auth.identity_files', 'Select an identity file');
  return spec;
}
export function redactSpec(spec: Spec): PublicSpec {
  const out: PublicSpec = structuredClone(spec);
  for (const key of ['password', 'passphrase'] as const) {
    if (out.auth?.[key]?.source === 'literal') out.auth[key] = { source: 'literal' };
  }
  return out;
}
export class CredentialError extends Error {}
export function readSecret(secret?: Secret): string | undefined {
  if (!secret || secret.source === 'prompt') return undefined;
  if (secret.source === 'literal') return secret.value;
  try {
    const stat = statSync(secret.path);
    if (!stat.isFile()) throw new CredentialError('Credential source must be a regular file');
    if (stat.size > 1025) throw new CredentialError('Credential must be at most 1023 UTF-8 bytes');
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(secret.path));
    return secretValue.parse(value.replace(/\r?\n$/, ''));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new CredentialError('Credential file could not be read');
    throw error;
  }
}

export function configurationDirectory(args: string[], cwd: string, defaultDirectory: string): string {
  const paths = parseArgs({ args, options: { config: { type: 'string', multiple: true } }, strict: false, allowPositionals: true }).values.config;
  return configPath(paths, cwd) ?? resolve(defaultDirectory);
}

export function configPath([path, ...extra]: (string | boolean)[] = [], cwd = process.cwd()) {
  if (extra.length) throw new Error('--config may only be specified once');
  if (path === undefined) return;
  if (typeof path !== 'string' || !path || path.startsWith('--')) throw new Error('--config requires a directory path');
  return expandPath(path, cwd);
}

/** Creates a private, valid configuration without overwriting an existing file. */
export function ensureConfiguration(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try { writeFileSync(configFile(root), marker, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

/** Split the source only after validating every section. The version changes last. */
async function splitConfiguration(root: string, file: string, document: Document) {
  const schema = z.strictObject({
    version: z.literal(1), settings: settingsFileSchema.optional(), defaults: specSchema.optional(),
    profiles: z.record(profileIdSchema, profileSchema).optional(),
  });
  const result = await schema.safeParseAsync(configurationValues(file, document));
  if (!result.success) {
    const fields = result.error.issues.flatMap(issue => issue.code === 'unrecognized_keys'
      ? issue.keys.map(key => [...issue.path, key].join('.')) : [issue.path.join('.')]);
    throw new Error(`${file}: Invalid version 1 configuration at ${fields.join(', ')}`);
  }
  if (!isMap(document.contents)) throw new Error(`${file}: Expected a mapping`);

  const directory = join(root, 'profiles');
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const conflict = [settingsFile(root), join(root, 'defaults.yaml')].find(exists);
  if (conflict) throw new Error(`${file}: Existing configuration file ${conflict}`);
  if (exists(directory)) {
    const profile = readdirSync(directory).find(name => name.endsWith('.yaml'));
    if (profile) throw new Error(`${file}: Existing configuration file ${join(directory, profile)}`);
  }

  const files = new Map<string, string>();
  const add = (path: string, value: unknown, comment?: string | null) => {
    const output = new Document(value);
    output.schema = document.schema;
    output.directives = document.directives?.clone();
    output.commentBefore = comment ?? null;
    // Keep local aliases. Resolve references to anchors left in another file.
    visit(output, {
      Alias(_, alias) {
        if (alias.resolve(output)) return;
        const copy = document.createNode(alias.toJS(document));
        copy.commentBefore = alias.commentBefore;
        copy.comment = alias.comment;
        return copy;
      },
    });
    files.set(path, output.toString({ lineWidth: 0 }));
  };
  for (const { key, value } of document.contents.items) {
    if (!isScalar(key)) throw new Error(`${file}: Invalid configuration key`);
    if (key.value === 'version') continue;
    if (key.value === 'profiles') {
      const profiles = isAlias(value) ? value.resolve(document) : value;
      if (!isMap(profiles)) throw new Error(`${file}: Invalid profiles`);
      const wrapper = isAlias(value) ? value : profiles;
      let header = [key.commentBefore, wrapper.commentBefore];
      for (const profile of profiles.items) {
        if (!isScalar(profile.key) || !Object.hasOwn(result.data.profiles ?? {}, String(profile.key.value)))
          throw new Error(`${file}: Invalid profile ID`);
        const comments = [...header, profile.key.commentBefore].filter(Boolean).join('\n');
        add(profileFile(root, String(profile.key.value)), profile.value, comments);
        header = [];
      }
      document.comment = [...header, wrapper.comment, document.comment].filter(Boolean).join('\n') || null;
    } else add(join(root, key.value + '.yaml'), value, key.commentBefore);
  }

  for (const key of ['settings', 'defaults', 'profiles']) document.delete(key);
  document.set('version', 2);
  const source = document.toString({ lineWidth: 0 });
  const target = realpathSync.native(file);
  accessSync(target, constants.W_OK);
  if (Object.keys(result.data.profiles ?? {}).length) mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [path, source] of files) writeFileSync(path, source, { flag: 'wx', mode: 0o600 });
  writeAtomic(target, source, statSync(target).mode & 0o777);
}
