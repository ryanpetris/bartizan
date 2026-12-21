import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse, stringify, TomlError } from 'smol-toml';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { builtins, defaultSettings, normalizeHost, profileIdPattern, usernamePattern, type Settings } from '../shared';
import { settingsSchema, fontSchema, fontSizeSchema } from './settings';
import { writeNew } from './files';
import { rejectedOptions } from './ssh';
import { fingerprintPattern, publicKeyFingerprint } from './host-keys';

const text = z.string().refine(s => !/[\x00-\x1f\x7f]/.test(s), 'Control characters are not allowed');
export const secretValue = z.string().refine(s => Buffer.byteLength(s, 'utf8') <= 1023, 'Credential must be at most 1023 UTF-8 bytes').refine(s => !/[\0\r\n]/.test(s), 'Credential must be a single line');
const name = text.min(1);
const pathValue = name.refine(s => !s.includes('${') && !s.startsWith('$'), 'Use a literal path');
export const secretSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('prompt') }),
  z.object({ source: z.literal('literal'), value: secretValue }),
  z.object({ source: z.literal('file'), path: pathValue }),
]);
const algorithms = z.string().regex(/^[^\0\r\n]*$/, 'Expected a single line');
const yesNo = z.boolean();
const duration = z.union([z.int().nonnegative(), name]);
export const sshSchema = z.object({
  ConnectTimeout: duration.optional(), ServerAliveInterval: duration.optional(),
  ServerAliveCountMax: z.int().nonnegative().optional(),
  ForwardAgent: yesNo.optional(), Compression: yesNo.optional(),
  TCPKeepAlive: yesNo.optional(), AddressFamily: z.enum(['any', 'inet', 'inet6']).optional(),
  LogLevel: name.optional(),
  KexAlgorithms: algorithms.optional(), Ciphers: algorithms.optional(), MACs: algorithms.optional(),
  HostKeyAlgorithms: algorithms.optional(), PubkeyAcceptedAlgorithms: algorithms.optional(),
});
export const specSchema = z.object({
  label: name.optional(),
  host: name.transform((value, ctx) => {
    const host = normalizeHost(value);
    if (host === undefined) { ctx.addIssue({ code: 'custom', message: 'Invalid host' }); return z.NEVER; }
    return host;
  }).optional(),
  username: text.regex(usernamePattern, 'Invalid username').optional(),
  port: z.number().int().min(1).max(65535).optional(),
  auth: z.object({
    method: z.enum(['auto', 'agent', 'key', 'password', 'keyboard-interactive']).optional(),
    identity_files: z.array(pathValue).optional(),
    agent: pathValue.optional(),
    password: secretSchema.optional(), passphrase: secretSchema.optional(),
  }).optional(),
  host_keys: z.object({ policy: z.enum(['ask', 'strict', 'accept-new', 'off']).optional(), fingerprints: z.array(z.string().regex(fingerprintPattern, 'Expected a SHA256 host key fingerprint')).optional(), public_keys: z.array(z.string().refine(async value => { try { await publicKeyFingerprint(value); return true; } catch { return false; } }, 'Expected a supported plain OpenSSH public key')).optional() }).optional(),
  remote_sessions: z.boolean().optional(),
  terminal: z.object({ webgl: z.boolean().optional(), ligatures: z.boolean().optional(), font: fontSchema.optional(), font_size: fontSizeSchema.optional(), scrollback: z.number().int().min(0).max(100000).optional() }).optional(),
  ssh: sshSchema.optional(),
});
export type Spec = z.infer<typeof specSchema>;
export type Secret = z.infer<typeof secretSchema>;
export type PublicSecret = Exclude<Secret, { source: 'literal' }> | { source: 'literal' };
export type PublicSpec = Omit<Spec, 'auth'> & { auth?: Omit<NonNullable<Spec['auth']>, 'password' | 'passphrase'> & { password?: PublicSecret; passphrase?: PublicSecret } };
export type Profile = { id: string; tags: string[]; spec: Spec };
export type PublicProfile = Omit<Profile, 'spec'> & { spec: PublicSpec };
export type Catalog = { settings: Settings; savedSettings?: Partial<Settings>; defaults: Spec; profiles: Profile[]; root: string };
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
export const settingsFileSchema = z.object(settingsSchema.shape).partial();
const configFile = (root: string) => join(root, 'config.toml');
const marker = 'version = 3\n';
export const settingsFile = (root: string) => join(root, 'settings.toml');
export const profileFile = (root: string, id: string) => join(root, 'profiles', id + '.toml');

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
/** Parser messages include source lines that may contain credentials. */
export function parseConfiguration(file: string, source = readConfiguration(file)) {
  try { return parse(source); }
  catch (error) {
    const position = error instanceof TomlError ? `:${error.line}:${error.column}` : '';
    throw new Error(`${file}${position}: Invalid TOML`);
  }
}

export function catalogProfile(root: string, id: string, raw: z.infer<typeof profileSchema>): Profile {
  const { tags = [], ...spec } = raw;
  return { id, tags, spec: locate(spec, root) };
}

export function requireVersion(root: string) {
  const file = configFile(root);
  const config = parseConfiguration(file);
  if (config.version !== 3 || Object.keys(config).length !== 1)
    throw new Error(`${file}: Invalid configuration or unsupported version`);
}

type Report = (message: string) => void;
async function loadFile<T>(file: string, schema: z.ZodType<T>, report: Report) {
  try {
    if (lstatSync(file, { throwIfNoEntry: false })) return await schema.parseAsync(parseConfiguration(file));
  } catch (error) {
    report(error instanceof z.ZodError ? file + ': Invalid configuration' : (error as Error).message);
  }
}
export function loadSettings(root: string, report: Report) {
  return loadFile(settingsFile(root), settingsFileSchema, report);
}

function profileEntries(directory: string, report: Report) {
  try {
    if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    report((error as Error).message);
    return [];
  }
}

export async function loadCatalog(root: string, { startup = false, onError = console.error }: { startup?: boolean; onError?: Report } = {}): Promise<Catalog> {
  root = resolve(root);
  const report = (message: string) => {
    if (!startup) throw new Error(message);
    onError(message);
  };
  try {
    if (startup && !lstatSync(configFile(root), { throwIfNoEntry: false })) await initializeConfiguration(root, report);
    requireVersion(root);
  } catch (error) { report((error as Error).message); }

  const savedSettings = await loadSettings(root, report) ?? {};
  const defaults = await loadFile(join(root, 'defaults.toml'), specSchema, report) ?? {};
  const profiles: Profile[] = [];
  for (const entry of profileEntries(join(root, 'profiles'), report)) {
    if (entry.isDirectory() || !entry.name.endsWith('.toml')) continue;
    const id = entry.name.slice(0, -5);
    const file = profileFile(root, id);
    if (!profileIdSchema.safeParse(id).success) {
      report(file + ': Invalid profile ID');
      continue;
    }
    const raw = await loadFile(file, profileSchema, report);
    if (raw) profiles.push(catalogProfile(root, id, raw));
  }
  profiles.sort((a, b) => a.id.localeCompare(b.id));
  return { settings: { ...defaultSettings, ...savedSettings }, savedSettings, defaults: locate(defaults, root), profiles, root };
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
  try { writeNew(configFile(root), marker); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

function readYaml(file: string) {
  const document = parseDocument(readConfiguration(file));
  if (document.errors.length || document.warnings.length) return;
  return document.contents === null ? {} : document.toJS();
}

function conversionError(file: string, error: unknown, report: Report) {
  // YAML parser messages can include literal credentials.
  report(`Cannot convert ${file}: ${(error as NodeJS.ErrnoException).code ?? 'invalid YAML'}`);
}

function isVersion2(file: string, report: Report) {
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return false;
    if (z.strictObject({ version: z.literal(2) }).safeParse(readYaml(file)).success) return true;
    report(`Cannot convert ${file}: invalid configuration or unsupported version`);
  } catch (error) { conversionError(file, error, report); }
  return false;
}

async function convertFile(file: string, schema: typeof settingsFileSchema | typeof specSchema | typeof profileSchema, report: Report) {
  try {
    const target = file.slice(0, -5) + '.toml';
    if (!lstatSync(file, { throwIfNoEntry: false }) || lstatSync(target, { throwIfNoEntry: false })) return;
    const result = await schema.safeParseAsync(readYaml(file));
    if (!result.success) {
      report(`Cannot convert ${file}: invalid configuration`);
      return;
    }
    if ('ssh' in result.data && result.data.ssh && (await rejectedOptions(result.data.ssh)).length) {
      report(`Cannot convert ${file}: invalid OpenSSH options`);
      return;
    }
    writeNew(target, stringify(result.data));
    unlinkSync(file);
  } catch (error) { conversionError(file, error, report); }
}

async function initializeConfiguration(root: string, report: Report) {
  const config = join(root, 'config.yaml');
  if (!isVersion2(config, report)) return ensureConfiguration(root);

  await convertFile(join(root, 'settings.yaml'), settingsFileSchema, report);
  await convertFile(join(root, 'defaults.yaml'), specSchema, report);
  const directory = join(root, 'profiles');
  for (const entry of profileEntries(directory, report)) {
    const { name } = entry;
    if (!entry.isDirectory() && name.endsWith('.yaml') && profileIdSchema.safeParse(name.slice(0, -5)).success)
      await convertFile(join(directory, name), profileSchema, report);
  }
  try {
    writeNew(configFile(root), marker);
    unlinkSync(config);
  } catch (error) { conversionError(config, error, report); }
}
