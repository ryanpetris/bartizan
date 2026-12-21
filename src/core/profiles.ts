import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'smol-toml';
import { z } from 'zod';
import { merge, requireVersion, settingsFileSchema, settingsFile, profileFile, readSettings, readSpec, catalogProfile, locate, parseConfiguration, profileIdSchema, profileSchema, readConfiguration, resolveSpec, specSchema, tagsSchema, type Catalog, type Spec } from './config';
import { rejectedOptions } from './ssh';
import { writeAtomic, writeNew } from './files';
import { settings } from '../profile-fields';
import { defaultSettings, type Settings } from '../shared';

const fields = settings.map(([path]) => path);
export const profileChangesSchema = z.strictObject({ token: z.string().uuid(), values: specSchema, reset: z.array(z.enum(fields)).max(fields.length), tags: tagsSchema.optional() });
export const profileSaveSchema = profileChangesSchema.extend({ id: profileIdSchema.optional(), connect: z.boolean() }).superRefine(async ({ values }, ctx) => {
  for (const key of await rejectedOptions(values.ssh ?? {}))
    ctx.addIssue({ code: 'custom', path: ['values', 'ssh', key], message: 'OpenSSH rejected ' + key });
});
type Changes = z.infer<typeof profileChangesSchema>;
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
  const profile = await readSpec(saved.file, document, profileSchema);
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
  const raw = applyChanges(draft, changes);
  const warnings = new Map(catalog.warnings);
  const updated = (id: string) => catalogProfile(catalog.root, id, raw, warnings, new Set());
  const profiles = draft.id ? catalog.profiles.map(profile => {
    if (profile.id === target) return updated(target);
    // Another profile can be a symlink to the same file.
    let path;
    try { path = realpathSync.native(profileFile(catalog.root, profile.id)); }
    catch { return profile; }
    return path === draft.target ? updated(profile.id) : profile;
  }) : [...catalog.profiles, updated(target)];
  return { file, id: target, source: stringify(raw), catalog: { ...catalog, profiles, warnings }, profile: raw };
}

/** Refuses a changed source or target before saving. */
function saveDocument(root: string, draft: Snapshot, source: string) {
  requireVersion(root);
  const current = snapshot(draft.file);
  if (current.source !== draft.source || current.target !== draft.target) throw new Error('Configuration changed on disk; reopen the profile');
  if (current.target) {
    accessSync(current.target, constants.W_OK);
    writeAtomic(current.target, source);
  } else {
    mkdirSync(dirname(draft.file), { recursive: true, mode: 0o700 });
    writeNew(draft.file, source);
  }
}

export function saveProfile(draft: Draft, prepared: Awaited<ReturnType<typeof prepareProfile>>) {
  const { file, source, id, profile } = prepared;
  saveDocument(draft.root, { ...draft, file }, source);
  Object.assign(draft, { file, source, id, profile, target: realpathSync.native(file) });
}

/** Resolves an unsaved draft as a connection without a profile. */
export function draftSpec(draft: Draft, changes: Changes): Spec {
  const { tags: _tags, ...spec } = applyChanges(draft, changes);
  return locate(spec, draft.root);
}

export function resolveDraft(catalog: Catalog, draft: Draft, changes: Changes): Spec {
  return resolveSpec(catalog, undefined, draftSpec(draft, changes));
}

export async function saveSettings(catalog: Catalog, patch: Partial<Settings>): Promise<Catalog> {
  const draft = snapshot(settingsFile(catalog.root));
  const current = await readSettings(draft.file, parseConfiguration(draft.file, draft.source ?? ''));
  const settings = { ...current, ...settingsFileSchema.parse(patch) };
  saveDocument(catalog.root, draft, stringify(settings));
  const warnings = new Map(catalog.warnings);
  warnings.delete('settings.toml');
  return { ...catalog, settings: { ...defaultSettings, ...settings }, warnings };
}
