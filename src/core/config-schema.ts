import { z } from 'zod';
import { normalizeHost, profileIdPattern, usernamePattern, type Settings, type SettingsPatch } from '../shared';
import { terminalFields } from './settings';
import { validHostKey } from './host-keys';

const text = z.string().refine(s => !/[\x00-\x1f\x7f]/.test(s), 'Control characters are not allowed');
export const secretValue = z.string().refine(s => Buffer.byteLength(s, 'utf8') <= 1023, 'Credential must be at most 1023 UTF-8 bytes').refine(s => !/[\0\r\n]/.test(s), 'Credential must be a single line');
const name = text.min(1);
export const pathValue = name.refine(s => !s.includes('${') && !s.startsWith('$'), 'Use a literal path');
export const secretSchema = z.union([
  z.literal('prompt'),
  z.object({ literal: secretValue, file: z.never().optional() }),
  z.object({ file: pathValue, literal: z.never().optional() }),
]);
const algorithms = z.string().regex(/^[^\0\r\n]*$/, 'Expected a single line');
const yesNo = z.boolean();
const duration = z.union([z.int().nonnegative(), name]);
export const sshSchema = z.object({
  ConnectTimeout: duration.nullish(), ServerAliveInterval: duration.nullish(),
  ServerAliveCountMax: z.int().nonnegative().nullish(),
  ForwardAgent: yesNo.nullish(), Compression: yesNo.nullish(),
  TCPKeepAlive: yesNo.nullish(), AddressFamily: z.enum(['any', 'inet', 'inet6']).nullish(),
  LogLevel: name.nullish(),
  KexAlgorithms: algorithms.nullish(), Ciphers: algorithms.nullish(), MACs: algorithms.nullish(),
  HostKeyAlgorithms: algorithms.nullish(), PubkeyAcceptedAlgorithms: algorithms.nullish(),
});
export const portSchema = z.int().min(1).max(65535);
export const userSchema = text.regex(usernamePattern, 'Invalid username');
export const methodSchema = z.enum(['auto', 'agent', 'key', 'password', 'keyboard-interactive']);
export const pinsSchema = z.array(z.string().refine(validHostKey, 'Expected a plain OpenSSH public key'));
export const specSchema = z.object({
  name: name.optional(),
  host: name.transform((value, ctx) => {
    const host = normalizeHost(value);
    if (host === undefined) { ctx.addIssue({ code: 'custom', message: 'Invalid host' }); return z.NEVER; }
    return host;
  }).optional(),
  user: userSchema.nullish(),
  port: portSchema.nullish(),
  auth: z.object({
    method: methodSchema.nullish(),
    key_files: z.array(pathValue).nullish(),
    agent: z.union([z.boolean(), pathValue]).nullish(),
    password: secretSchema.nullish(), passphrase: secretSchema.nullish(),
  }).optional(),
  host_keys: z.object({
    on_unknown: z.enum(['ask', 'reject', 'accept-new', 'ignore']).nullish(),
    pinned: pinsSchema.nullish(),
  }).optional(),
  remote_sessions: z.boolean().nullish(),
  terminal: z.object({
    font: terminalFields.font.nullish(), font_size: terminalFields.font_size.nullish(),
    ligatures: terminalFields.ligatures.nullish(), webgl: terminalFields.webgl.nullish(),
    scrollback: terminalFields.scrollback.nullish(),
  }).optional(),
  ssh: sshSchema.optional(),
});
export const defaultsSchema = specSchema.omit({ name: true, host: true, terminal: true, remote_sessions: true });
export type Spec = z.infer<typeof specSchema>;
export type Secret = z.infer<typeof secretSchema>;
export type PublicSecret = 'prompt' | { file: string } | { literal: true } | null;
export type PublicSpec = Omit<Spec, 'auth'> & { auth?: Omit<NonNullable<Spec['auth']>, 'password' | 'passphrase'> & { password?: PublicSecret; passphrase?: PublicSecret } };
export type Profile = { id: string; tags: string[]; spec: Spec };
export type PublicProfile = Omit<Profile, 'spec'> & { spec: PublicSpec };
export type Catalog = { settings: Settings; savedSettings?: SettingsPatch; defaults: Spec; profiles: Profile[]; root: string };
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
