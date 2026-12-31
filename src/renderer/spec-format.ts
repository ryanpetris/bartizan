import type { SectionId } from '../profile-fields';

export const sections: [SectionId, string][] = [
  ['connection', 'Connection'], ['authentication', 'Authentication'], ['host-keys', 'Host Keys'],
  ['terminal', 'Terminal'], ['ssh', 'SSH Options'],
];

export const labels: Record<string, Record<string, string>> = {
  'auth.method': { auto: 'Automatic', agent: 'SSH Agent', key: 'Identity File', password: 'Password', 'keyboard-interactive': 'Keyboard-Interactive' },
  'trust.on_unknown': { ask: 'Ask', reject: 'Reject', 'accept-new': 'Accept New', ignore: 'Ignore' },
  remote_sessions: { true: 'Enabled', false: 'Disabled' },
  'terminal.ligatures': { true: 'Enabled', false: 'Disabled' },
  'terminal.webgl': { true: 'Enabled', false: 'Disabled' },
  secret: { prompt: 'Ask Each Time', literal: 'Saved', file: 'From File' },
  boolean: { true: 'Yes', false: 'No' },
};

export const get = (object: unknown, path: string): unknown => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], object);
export function set(object: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split('.'); const last = keys.pop()!;
  let target = object;
  for (const key of keys) target = (target[key] ??= {}) as Record<string, unknown>;
  target[last] = value;
}

export function format(path: string, value: unknown): string {
  if (value === undefined) return '';
  if (value === null) return 'Built-in';
  if (path === 'auth.agent') return value === true ? 'SSH_AUTH_SOCK' : value === false ? 'None' : String(value);
  if (value === 'prompt' && (path === 'auth.password' || path === 'auth.passphrase')) return labels.secret.prompt;
  if (typeof value === 'boolean') return (labels[path] ?? labels.boolean)[String(value)];
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'None';
  if (value && typeof value === 'object') {
    return 'file' in value ? `${labels.secret.file} ${value.file}` : labels.secret.literal;
  }
  if (path === 'terminal.font') return value === '' ? 'System Default' : String(value);
  return labels[path]?.[String(value)] ?? String(value);
}
