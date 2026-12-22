import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { merge, requireVersion, loadSettings, settingsFile, profileFile, catalogProfile, locate, parseConfiguration, profileIdSchema, profileSchema, readConfiguration, resolveSpec, specSchema, tagsSchema, type Catalog, type Spec } from './config';
import { settingsPatchSchema } from './settings';
import { rejectedOptions, sshHost } from './ssh';
import { stringifyConfiguration, writeAtomic, writeNew } from './files';
import { settings } from '../profile-fields';
import { defaultSettings, withSettings, type SettingsPatch } from '../shared';

const fields = settings.map(([path]) => path);
export const profileChangesSchema = z.strictObject({ token: z.string().uuid(), values: specSchema, reset: z.array(z.enum(fields)).max(fields.length), tags: tagsSchema.optional() });
export const profileSaveSchema = profileChangesSchema.extend({ id: profileIdSchema.optional(), connect: z.boolean() }).superRefine(async ({ values }, ctx) => {
  for (const key of await rejectedOptions(values.ssh ?? {}))
    ctx.addIssue({ code: 'custom', path: ['values', 'ssh', key], message: 'OpenSSH rejected ' + key });
});
type Changes = Omit<z.infer<typeof profileChangesSchema>, 'token'>;
type RawProfile = z.infer<typeof profileSchema>;
type Snapshot = { file: string; source?: string; target?: string };
export type Draft = Snapshot & { root: string; id?: string; profile?: RawProfile };

function snapshot(file: string): Snapshot {
  if (!lstatSync(file, { throwIfNoEntry: false })) return { file };
  return { file, source: readConfiguration(file), target: realpathSync.native(file) };
}

export async function profileDraft({ root, profiles }: Catalog, id?: string): Promise<Draft> {
  if (id === undefined) return { root, file: join(root, 'profiles') };
  if (!profiles.some(profile => profile.id === id)) throw new Error('Unknown profile');
  const saved = snapshot(profileFile(root, id));
  if (saved.source === undefined) throw new Error('Profile no longer exists');
  const document = parseConfiguration(saved.file, saved.source);
  const profile = await profileSchema.parseAsync(document);
  return { root, id, ...saved, profile };
}

function applyChanges(draft: Draft, changes: Changes): RawProfile {
  const profile: RawProfile = { ...draft.profile };
  const fields: Record<string, unknown> = profile;
  for (const path of changes.reset) {
    const [key, field] = path.split('.');
    if (field) {
      const section = { ...fields[key] as Record<string, unknown> };
      delete section[field];
      if (Object.keys(section).length) {
        fields[key] = section;
        continue;
      }
    }
    delete fields[key];
  }
  if (changes.tags !== undefined) profile.tags = changes.tags;
  return merge(profile, changes.values);
}

export async function prepareProfile(catalog: Catalog, draft: Draft, changes: Changes, id?: string) {
  const target = id ?? draft.id;
  if (target === undefined) throw new Error('Profile ID is required');
  if (draft.id && target !== draft.id) throw new Error('Profile ID cannot be changed');
  const file = profileFile(catalog.root, target);
  if (!draft.id && (catalog.profiles.some(profile => profile.id === target) || lstatSync(file, { throwIfNoEntry: false }))) throw new Error('Profile ID already exists');
  const raw = await profileSchema.parseAsync(applyChanges(draft, changes));
  const updated = (id: string) => catalogProfile(catalog.root, id, raw);
  const profiles = draft.id ? catalog.profiles.map(profile => {
    if (profile.id === target) return updated(target);
    // Another profile can be a symlink to the same file.
    let path;
    try { path = realpathSync.native(profileFile(catalog.root, profile.id)); }
    catch { return profile; }
    return path === draft.target ? updated(profile.id) : profile;
  }) : [...catalog.profiles, updated(target)];
  return { file, id: target, source: stringifyConfiguration(raw), catalog: { ...catalog, profiles }, profile: raw };
}

function saveDocument(file: string, source: string, target?: string) {
  if (target) {
    accessSync(target, constants.W_OK);
    writeAtomic(target, source);
  } else {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeNew(file, source);
  }
}

export function saveProfile(draft: Draft, prepared: Awaited<ReturnType<typeof prepareProfile>>) {
  const { file, source, id, profile } = prepared;
  requireVersion(draft.root);
  const current = snapshot(file);
  if (current.source !== draft.source || current.target !== draft.target) throw new Error('Configuration changed on disk; reopen the profile');
  saveDocument(file, source, current.target);
  Object.assign(draft, { file, source, id, profile, target: realpathSync.native(file) });
}

export async function saveHostKey(catalog: Catalog, id: string, offered: Spec, publicKey: string) {
  const draft = await profileDraft(catalog, id);
  // A profile or its defaults can change while the trust dialog is open.
  const current = resolveSpec(catalog, undefined, locate(draft.profile!, catalog.root));
  if (sshHost(current.host!) !== offered.host || current.port !== offered.port ||
      current.host_keys?.on_unknown !== offered.host_keys?.on_unknown || current.host_keys?.pinned?.length)
    throw new Error('Host or trust settings changed. Reload configuration and reconnect.');
  const values = { host_keys: { pinned: [publicKey] } };
  const prepared = await prepareProfile(catalog, draft, { values, reset: [] });
  saveProfile(draft, prepared);
  return prepared.catalog;
}

/** Resolves an unsaved draft as a connection without a profile. */
export function draftSpec(draft: Draft, changes: Changes): Spec {
  const { tags: _tags, ...spec } = applyChanges(draft, changes);
  return locate(spec, draft.root);
}

export function resolveDraft(catalog: Catalog, draft: Draft, changes: Changes): Spec {
  return resolveSpec(catalog, undefined, draftSpec(draft, changes));
}

export async function saveSettings(catalog: Catalog, patch: SettingsPatch): Promise<Catalog> {
  requireVersion(catalog.root);
  const file = settingsFile(catalog.root);
  const target = lstatSync(file, { throwIfNoEntry: false }) ? realpathSync.native(file) : undefined;
  const current = target ? await loadSettings(catalog.root, console.error) ?? catalog.savedSettings : {};
  const savedSettings = merge(current ?? {}, settingsPatchSchema.parse(patch));
  saveDocument(file, stringifyConfiguration(savedSettings), target);
  return { ...catalog, savedSettings, settings: withSettings(defaultSettings, savedSettings) };
}
