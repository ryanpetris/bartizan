import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isScalar, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
import { builtins, defaultSettings, normalizeHost, profileIdPattern, usernamePattern, type Settings } from '../shared';
import { settingsSchema, fontSchema, fontSizeSchema } from './settings';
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
export type Catalog = { settings: Settings; defaults: Spec; profiles: Profile[]; file: string; warning?: string };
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
export const fileSchema = z.strictObject({ version: z.literal(1), settings: settingsSchema.partial().optional(), defaults: specSchema.optional(), profiles: z.record(profileIdSchema, profileSchema).optional() });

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
export function locate(spec: Spec, file: string): Spec {
  const out = structuredClone(spec);
  if (out.auth?.identity_files) out.auth.identity_files = out.auth.identity_files.map(p => expandPath(p, dirname(file)));
  if (out.auth?.agent && out.auth.agent !== 'SSH_AUTH_SOCK' && out.auth.agent !== 'none') out.auth.agent = expandPath(out.auth.agent, dirname(file));
  for (const s of [out.auth?.password, out.auth?.passphrase]) if (s?.source === 'file') s.path = expandPath(s.path, dirname(file));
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
  const document = parseDocument(source, { uniqueKeys: (a, b) => isScalar(a) && isScalar(b) ? String(a.value) === String(b.value) : a === b });
  const problem = document.errors[0] ?? document.warnings[0];
  const position = problem?.linePos?.[0];
  if (problem) throw new Error(`${file}:${position ? `${position.line}:${position.col}:` : ''} Invalid YAML`);
  return document;
}

/** Only the file loader can discard invalid settings. Editors validate their changes against the strict schemas. */
async function readValues(file: string, document: Document) {
  const input = document.toJS();
  const ignored = new Set<string>();
  // Zod skips this reserved record key.
  if (input?.profiles && Object.hasOwn(input.profiles, '__proto__')) ignored.add('profiles.__proto__');
  const result = await fileSchema.safeParseAsync(input);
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
      if (!path.length || path[0] === 'version') throw new Error(`${file}: Invalid configuration or unsupported version`);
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
  const config = result.success ? result.data : await fileSchema.parseAsync(input);
  const checkOptions = async (path: string, spec?: Spec) => {
    if (!spec?.ssh) return;
    for (const key of await rejectedOptions(spec.ssh)) {
      ignored.add(path + '.ssh.' + key);
      delete spec.ssh[key];
    }
  };
  return { config, ignored, checkOptions };
}

export async function readProfile(file: string, document: Document, id: string) {
  const { config: { profiles }, checkOptions } = await readValues(file, document);
  const profile = profiles && Object.hasOwn(profiles, id) ? profiles[id] : undefined;
  if (!profile) throw new Error('Profile no longer exists');
  await checkOptions('profiles.' + id, profile);
  return profile;
}

export async function readCatalog(file: string, document: Document) {
  file = resolve(file);
  const { config, ignored, checkOptions } = await readValues(file, document);
  await checkOptions('defaults', config.defaults);
  for (const [id, profile] of Object.entries(config.profiles ?? {})) await checkOptions('profiles.' + id, profile);
  const warning = ignored.size ? `Ignored configuration entries: ${[...ignored].join(', ')}` : undefined;

  const defaults = locate(config.defaults ?? {}, file);
  const profiles = Object.entries(config.profiles ?? {}).map(([id, raw]) => {
    const { tags = [], ...settings } = raw;
    return { id, tags, spec: locate(settings, file) };
  });
  const catalog: Catalog = { settings: { ...defaultSettings, ...config.settings }, defaults, profiles, file, warning };
  return { catalog, profiles: config.profiles };
}

export async function loadCatalog(file: string, source?: string): Promise<Catalog> {
  return (await readCatalog(file, parseConfiguration(file, source))).catalog;
}
/** Live controls still follow defaults when their profile is missing or incomplete. */
export function connectionSettings(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
  const profile = profileId ? catalog.profiles.find(p => p.id === profileId) : undefined;
  return merge(merge(merge(builtins, catalog.defaults), profile?.spec ?? {}), patch);
}
export async function resolveSpec(catalog: Catalog, profileId: string | undefined, overrides: unknown): Promise<Spec> {
  const patch = locate(await specSchema.parseAsync(overrides), resolve(process.cwd(), 'overrides.yaml'));
  return resolvePrepared(catalog, profileId, patch);
}
/** Drafts and live connections already have validated overrides with absolute paths. */
export function resolvePrepared(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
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

export function configurationFile(args: string[], cwd: string, defaultFile: string): string {
  const [path, ...extra] = parseArgs({ args, options: { config: { type: 'string', multiple: true } }, strict: false, allowPositionals: true }).values.config ?? [];
  if (extra.length) throw new Error('--config may only be specified once');
  if (path === undefined) return resolve(defaultFile);
  if (typeof path !== 'string' || !path || path.startsWith('--')) throw new Error('--config requires a file path');
  return expandPath(path, cwd);
}

/** Creates a private, valid configuration without overwriting an existing file. */
export function ensureConfiguration(file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { writeFileSync(file, 'version: 1\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}
