import { accessSync, constants, lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defaultsSchema, methodSchema, pathValue, pinsSchema, portSchema, profileIdSchema, profileSchema, secretValue, specSchema, sshSchema, userSchema, type Spec } from './config-schema';
import { parseConfiguration, readConfiguration, stringifyConfiguration, writeAtomic, writeNew } from './files';
import { settingsFileSchema, settingsSchema, terminalFields } from './settings';

const ui = settingsSchema.shape.ui.shape;
const settingsV2 = z.object({
  appearance: ui.color_mode, theme: ui.theme, interfaceFont: ui.font, alwaysShowFocusOutlines: z.boolean(),
  terminalAppearance: settingsSchema.shape.terminal.shape.color_mode, terminalFont: terminalFields.font,
  terminalFontSize: terminalFields.font_size, terminalLigatures: z.boolean(), terminalWebgl: z.boolean(),
  remoteSessionIntegration: z.boolean(),
}).partial();
const credential = z.discriminatedUnion('source', [
  z.object({ source: z.literal('prompt') }),
  z.object({ source: z.literal('file'), path: pathValue }),
  z.object({ source: z.literal('literal'), value: secretValue }),
]).transform(s => s.source === 'prompt' ? 'prompt' as const : s.source === 'file' ? { file: s.path } : { literal: s.value });
const connectionV2 = z.object({
  label: specSchema.shape.name,
  host: specSchema.shape.host,
  username: userSchema.optional(),
  port: portSchema.optional(),
  auth: z.object({
    method: methodSchema.optional(),
    identity_files: z.array(pathValue).optional(),
    agent: pathValue.optional(),
    password: credential.optional(),
    passphrase: credential.optional(),
  }).optional(),
  host_keys: z.object({
    policy: z.enum(['ask', 'strict', 'accept-new', 'off']).optional(),
    public_keys: pinsSchema.optional(),
  }).optional(),
  terminal: z.object(terminalFields).partial().optional(),
  remote_sessions: z.boolean().optional(),
  ssh: sshSchema.refine(options => !Object.values(options).includes(null)).optional(),
});

function connection({ label, username, auth, host_keys, ...rest }: z.infer<typeof connectionV2>): Spec {
  const policy = host_keys?.policy;
  return {
    ...rest, name: label, user: username,
    auth: auth && {
      method: auth.method, key_files: auth.identity_files, password: auth.password, passphrase: auth.passphrase,
      agent: auth.agent === 'SSH_AUTH_SOCK' ? true : auth.agent === 'none' ? false : auth.agent,
    },
    trust: host_keys && {
      on_unknown: policy === 'strict' ? 'reject' : policy === 'off' ? 'ignore' : policy,
      pinned: host_keys.public_keys,
    },
  };
}

/** Validate all migration inputs before replacing any file. The version marker is written last. */
export async function migrateConfiguration(root: string, version: 2 | 3, marker: string) {
  const writes = new Map<string, { before?: string; after: string }>();
  async function read<T>(file: string, schema: z.ZodType<T>) {
    const target = realpathSync.native(file);
    const before = readConfiguration(target);
    const parsed = await schema.safeParseAsync(parseConfiguration(file, before));
    if (!parsed.success) throw new Error(`${file}: Invalid configuration`);
    function replace(after: string) {
      accessSync(target, constants.W_OK);
      writes.set(target, { before, after });
    }
    return { data: parsed.data, replace };
  }

  const defaultsFile = join(root, 'defaults.yaml');
  const settingsFile = join(root, 'settings.yaml');
  const directory = join(root, 'profiles');
  const profiles: string[] = [];
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() || !entry.name.endsWith('.yaml')) continue;
      const file = join(directory, entry.name);
      if (!profileIdSchema.safeParse(entry.name.slice(0, -5)).success) throw new Error(`${file}: Invalid profile ID`);
      profiles.push(file);
    }
  }

  if (version === 3) {
    // A field ignored by v3 must not become an active trust policy on upgrade.
    const keys = { host_keys: specSchema.shape.trust, trust: z.unknown().optional() };
    const defaultsV3 = defaultsSchema.extend(keys);
    const profileV3 = specSchema.extend({ tags: profileSchema.shape.tags, ...keys });
    async function renameTrust(file: string, schema: typeof defaultsV3 | typeof profileV3) {
      const { data, replace } = await read(file, schema);
      const { host_keys, trust, ...rest } = data;
      if (host_keys || trust !== undefined) replace(stringifyConfiguration({ ...rest, trust: host_keys }));
    }
    if (lstatSync(defaultsFile, { throwIfNoEntry: false })) await renameTrust(defaultsFile, defaultsV3);
    for (const file of profiles) await renameTrust(file, profileV3);
  } else {
    const shared = lstatSync(defaultsFile, { throwIfNoEntry: false }) && await read(defaultsFile, connectionV2);
    const defaults = shared?.data;
    if (shared) shared.replace(stringifyConfiguration(await defaultsSchema.parseAsync(connection(shared.data))));

    const preferences = lstatSync(settingsFile, { throwIfNoEntry: false }) && await read(settingsFile, settingsV2);
    const saved = preferences?.data;
    if (saved || defaults?.terminal || defaults?.remote_sessions !== undefined) {
      const ui = {
        theme: saved?.theme, color_mode: saved?.appearance, font: saved?.interfaceFont,
        focus_outlines: saved?.alwaysShowFocusOutlines === undefined ? undefined : saved.alwaysShowFocusOutlines ? 'always' : 'auto',
      };
      const terminal = {
        color_mode: saved?.terminalAppearance, font: saved?.terminalFont, font_size: saved?.terminalFontSize,
        ligatures: saved?.terminalLigatures, webgl: saved?.terminalWebgl, ...defaults?.terminal,
      };
      const settings = settingsFileSchema.parse({
        ui: Object.values(ui).some(v => v !== undefined) ? ui : undefined,
        terminal: Object.values(terminal).some(v => v !== undefined) ? terminal : undefined,
        remote_sessions: defaults?.remote_sessions ?? saved?.remoteSessionIntegration,
      });
      if (preferences) preferences.replace(stringifyConfiguration(settings));
      else writes.set(settingsFile, { after: stringifyConfiguration(settings) });
    }

    const profileV2 = connectionV2.extend({ tags: profileSchema.shape.tags });
    for (const file of profiles) {
      const { data, replace } = await read(file, profileV2);
      const profile = connection(data);
      profile.host ??= defaults?.host;
      profile.name ??= defaults?.label;
      replace(stringifyConfiguration(await profileSchema.parseAsync(profile)));
    }
  }

  const file = join(root, 'config.yaml');
  const config = await read(file, z.strictObject({ version: z.literal(version) }));
  config.replace(marker);
  const originals = new Map<string, string | undefined>();
  try {
    for (const [target, { before, after }] of writes) {
      if (before === undefined) writeNew(target, after);
      else writeAtomic(target, after);
      originals.set(target, before);
    }
  } catch (error) {
    for (const [target, before] of originals) {
      if (before === undefined) unlinkSync(target);
      else writeAtomic(target, before);
    }
    throw error;
  }
}
