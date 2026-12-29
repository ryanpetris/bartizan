import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { builtins, connectionDefaults, defaultSettings, withSettings } from '../shared';
import { settingsFileSchema } from './settings';
import { parseConfiguration, writeNew } from './files';
export { parseConfiguration, readConfiguration } from './files';
import { defaultsSchema, profileIdSchema, profileSchema, secretValue, type Catalog, type Profile, type PublicSecret, type PublicSpec, type Secret, type Spec } from './config-schema';
import { migrateConfiguration } from './migrate';
export { profileIdSchema, profileSchema, secretSchema, secretValue, specSchema, sshSchema, tagsSchema, portSchema, type Catalog, type Profile, type SavedTab, type TabSummary, type PublicProfile, type PublicSecret, type PublicSpec, type Secret, type Spec } from './config-schema';

const configFile = (root: string) => join(root, 'config.yaml');
const currentVersion = 4;
const marker = `version: ${currentVersion}\n`;
export const settingsFile = (root: string) => join(root, 'settings.yaml');
export const profileFile = (root: string, id: string) => join(root, 'profiles', id + '.yaml');

export function merge<T>(base: T, patch: Partial<T>, reset?: T): T {
  const result = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    const fallback = (reset as Record<string, unknown> | undefined)?.[key];
    if (value === null && reset !== undefined) {
      if (fallback === undefined) delete result[key];
      else result[key] = structuredClone(fallback);
      continue;
    }
    result[key] = value && typeof value === 'object' && !Array.isArray(value) && key !== 'password' && key !== 'passphrase'
      ? merge((result[key] && typeof result[key] === 'object' ? result[key] : {}) as object, value, fallback as object)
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
  if (out.auth?.key_files) out.auth.key_files = out.auth.key_files.map(p => expandPath(p, root));
  if (typeof out.auth?.agent === 'string') out.auth.agent = expandPath(out.auth.agent, root);
  for (const s of [out.auth?.password, out.auth?.passphrase]) if (s && s !== 'prompt' && s.file !== undefined) s.file = expandPath(s.file, root);
  return out;
}
export function catalogProfile(root: string, id: string, raw: z.infer<typeof profileSchema>): Profile {
  const { tags = [], tabs, default_tab, ...spec } = structuredClone(raw);
  const profile: Profile = { id, tags, spec: locate(spec, root) };
  if (tabs) {
    for (const tab of Object.values(tabs)) {
      if (tab.type === 'vnc' && tab.password && tab.password !== 'prompt' && tab.password.file !== undefined)
        tab.password.file = expandPath(tab.password.file, root);
    }
    profile.tabs = tabs;
  }
  if (default_tab) profile.default_tab = default_tab;
  return profile;
}

function version(root: string) {
  const file = configFile(root);
  const parsed = z.strictObject({ version: z.literal([2, 3, currentVersion]) }).safeParse(parseConfiguration(file));
  if (!parsed.success) throw new Error(`${file}: Invalid configuration or unsupported version`);
  return parsed.data.version;
}

export function requireVersion(root: string) {
  if (version(root) !== currentVersion)
    throw new Error(`${configFile(root)}: Invalid configuration or unsupported version`);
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
  if (startup) {
    let sourceVersion;
    try {
      ensureConfiguration(root);
      sourceVersion = version(root);
    } catch (error) { report((error as Error).message); }
    if (sourceVersion !== undefined && sourceVersion !== currentVersion) await migrateConfiguration(root, sourceVersion, marker);
  } else requireVersion(root);

  const savedSettings = await loadSettings(root, report) ?? {};
  const defaults = await loadFile(join(root, 'defaults.yaml'), defaultsSchema, report) ?? {};
  const profiles: Profile[] = [];
  for (const entry of profileEntries(join(root, 'profiles'), report)) {
    if (entry.isDirectory() || !entry.name.endsWith('.yaml')) continue;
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
  return { settings: withSettings(defaultSettings, savedSettings), savedSettings, defaults: locate(defaults, root), profiles, root };
}
/** Live controls still follow defaults when their profile is missing or incomplete. */
export function connectionSettings(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
  const profile = profileId ? catalog.profiles.find(p => p.id === profileId) : undefined;
  const global = { ...catalog.defaults, ...connectionDefaults(catalog.settings) };
  const defaults = merge(builtins, global, builtins);
  return merge(merge(defaults, profile?.spec ?? {}, builtins), patch, builtins);
}
/** Drafts and live connections already have validated overrides with absolute paths. */
export function resolveSpec(catalog: Catalog, profileId: string | undefined, patch: Spec): Spec {
  return validateConnection(catalog, profileId, connectionSettings(catalog, profileId, patch));
}
export function validateConnection(catalog: Catalog, profileId: string | undefined, spec: Spec): Spec {
  if (profileId && !catalog.profiles.some(p => p.id === profileId)) throw new Error('Unknown profile');
  const invalid = (path: string, message: string) => new z.ZodError([{ code: 'custom', path: path.split('.'), message, input: undefined }]);
  if (!spec.host) throw invalid('host', 'Host is required');
  if (spec.auth?.method === 'agent' && spec.auth.agent === false) throw invalid('auth.agent', 'Agent authentication requires an agent');
  if (spec.auth?.method === 'key' && !spec.auth.key_files?.length) throw invalid('auth.key_files', 'Select an identity file');
  return spec;
}
export function redactSpec(spec: Spec): PublicSpec {
  const { auth, ...rest } = spec;
  if (!auth) return rest;
  const { password, passphrase, ...options } = auth;
  const visible = (secret: Secret | null): PublicSecret =>
    secret && secret !== 'prompt' && secret.literal !== undefined ? { literal: true } : secret;
  const out: PublicSpec = { ...rest, auth: options };
  if (password !== undefined) out.auth!.password = visible(password);
  if (passphrase !== undefined) out.auth!.passphrase = visible(passphrase);
  return out;
}
export class CredentialError extends Error {}
export function readSecret(secret?: Secret | null): string | undefined {
  if (!secret || secret === 'prompt') return undefined;
  if (secret.literal !== undefined) return secret.literal;
  try {
    const stat = statSync(secret.file);
    if (!stat.isFile()) throw new CredentialError('Credential source must be a regular file');
    if (stat.size > 1025) throw new CredentialError('Credential must be at most 1023 UTF-8 bytes');
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(secret.file));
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
