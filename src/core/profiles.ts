import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Document, isMap, isNode, isScalar, isSeq, visit } from 'yaml';
import { z } from 'zod';
import { requireVersion2, settingsFile, profileFile, readSettings, readSpec, catalogProfile, locate, parseConfiguration, profileIdSchema, profileSchema, readConfiguration, resolveSpec, specSchema, tagsSchema, type Catalog, type Spec } from './config';
import { rejectedOptions } from './ssh';
import { writeAtomic } from './files';
import { settings } from '../profile-fields';
import { settingsSchema } from './settings';
import type { Settings } from '../shared';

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

/** Keep edits to an anchored value local to the field being changed. */
function unshare(document: Document, path: string[], replace = true) {
  const node = document.getIn(path, true);
  if (!isNode(node)) return;
  const edited = new Set<unknown>([node]);
  if (replace) visit(node, (_, child) => { edited.add(child); });
  visit(document, {
    Alias(_, alias) {
      const source = alias.resolve(document);
      if (!source || !edited.has(alias) && !edited.has(source)) return;
      // Resolve nested aliases here, before a later anchor can change their meaning.
      const copy = document.createNode(alias.toJS(document));
      copy.comment = alias.comment;
      copy.commentBefore = alias.commentBefore;
      return copy;
    },
  });
}

function applyChanges(document: Document, changes: Changes) {
  for (const path of changes.reset) {
    const keys = path.split('.');
    if (keys.length > 1) unshare(document, [keys[0]], false);
    unshare(document, keys);
    document.deleteIn(keys);
    for (let length = keys.length - 1; length > 0; length--) {
      const table = document.getIn(keys.slice(0, length), true);
      if (!isMap(table) || table.items.length) break;
      document.deleteIn(keys.slice(0, length));
    }
  }
  const set = (path: string[], value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      if (value === undefined) return;
      unshare(document, path);
      const node = document.getIn(path, true);
      if (isSeq(node) && Array.isArray(value)) {
        const previous = node.items;
        node.items = value.map(item => {
          const index = previous.findIndex(entry => isScalar(entry) && typeof entry.value === 'string'
            && (path[0] === 'tags' ? entry.value.trim() : entry.value) === item);
          return index < 0 ? document.createNode(item) : previous.splice(index, 1)[0];
        });
      } else document.setIn(path, value);
      return;
    }
    if (path.length) unshare(document, path, 'source' in value);
    // A credential replaces the whole mapping; the keys it keeps retain their comments.
    const node = document.getIn(path, true);
    if (node && !isMap(node)) document.setIn(path, document.createNode({}));
    if ('source' in value && isMap(node)) node.items = node.items.filter(pair => isScalar(pair.key) && Object.hasOwn(value, String(pair.key.value)));
    for (const [key, child] of Object.entries(value)) set([...path, key], child);
  };
  set([], changes.values);
  if (changes.tags !== undefined) set(['tags'], changes.tags);
}

export async function prepareProfile(catalog: Catalog, draft: Draft, changes: Changes, id?: string) {
  const target = id ?? draft.id;
  if (target === undefined) throw new Error('Profile ID is required');
  if (draft.id && target !== draft.id) throw new Error('Profile ID cannot be changed');
  const file = profileFile(catalog.root, target);
  if (!draft.id && (catalog.profiles.some(profile => profile.id === target) || lstatSync(file, { throwIfNoEntry: false }))) throw new Error('Profile ID already exists');
  const document = draft.source === undefined ? new Document({}) : parseConfiguration(file, draft.source);
  applyChanges(document, changes);
  const warnings = new Map(catalog.warnings);
  const ignored = new Set<string>();
  const raw = await readSpec(file, document, profileSchema, ignored);
  const updated = (id: string) => catalogProfile(catalog.root, id, raw, warnings, ignored);
  const profiles = draft.id ? catalog.profiles.map(profile => {
    if (profile.id === target) return updated(target);
    // Another profile can be a symlink to the same file.
    let path;
    try { path = realpathSync.native(profileFile(catalog.root, profile.id)); }
    catch { return profile; }
    return path === draft.target ? updated(profile.id) : profile;
  }) : [...catalog.profiles, updated(target)];
  return { file, id: target, source: document.toString({ lineWidth: 0 }), catalog: { ...catalog, profiles, warnings }, profile: raw };
}

/** Refuses a changed source or target before the atomic replacement. */
function saveDocument(root: string, draft: Snapshot, source: string) {
  requireVersion2(root);
  const current = snapshot(draft.file);
  if (current.source !== draft.source || current.target !== draft.target) throw new Error('Configuration changed on disk; reopen the profile');
  if (current.target) {
    accessSync(current.target, constants.W_OK);
    writeAtomic(current.target, source, statSync(current.target).mode & 0o777);
  } else {
    mkdirSync(dirname(draft.file), { recursive: true, mode: 0o700 });
    writeAtomic(draft.file, source);
  }
}

export function saveProfile(draft: Draft, prepared: Awaited<ReturnType<typeof prepareProfile>>) {
  const { file, source, id, profile } = prepared;
  saveDocument(draft.root, { ...draft, file }, source);
  Object.assign(draft, { file, source, id, profile, target: realpathSync.native(file) });
}

/** Resolves an unsaved draft as a connection without a profile. */
export function draftSpec(draft: Draft, changes: Changes): Spec {
  const document = new Document(draft.profile ?? {});
  applyChanges(document, changes);
  const { tags: _tags, ...spec }: RawProfile = document.toJS();
  return locate(spec, draft.root);
}

export function resolveDraft(catalog: Catalog, draft: Draft, changes: Changes): Spec {
  return resolveSpec(catalog, undefined, draftSpec(draft, changes));
}

export async function saveSettings(catalog: Catalog, patch: Partial<Settings>): Promise<Catalog> {
  const draft = snapshot(settingsFile(catalog.root));
  const document = parseConfiguration(draft.file, draft.source ?? '');
  for (const [key, value] of Object.entries(settingsSchema.partial().parse(patch))) {
    unshare(document, [key]);
    document.set(key, value);
  }
  const warnings = new Map(catalog.warnings);
  const settings = await readSettings(draft.file, document, warnings);
  saveDocument(catalog.root, draft, document.toString({ lineWidth: 0 }));
  return { ...catalog, settings, warnings };
}
