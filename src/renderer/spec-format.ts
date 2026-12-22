import type { SectionId } from '../profile-fields';

export const sections: [SectionId, string][] = [
  ['connection', 'Connection'], ['authentication', 'Authentication'], ['host-keys', 'Host Keys'],
  ['terminal', 'Terminal'], ['ssh', 'SSH Options'], ['algorithms', 'Algorithms'],
];

export const labels: Record<string, Record<string, string>> = {
  'auth.method': { auto: 'Automatic', agent: 'SSH Agent', key: 'Identity File', password: 'Password', 'keyboard-interactive': 'Keyboard-Interactive' },
  'host_keys.on_unknown': { ask: 'Ask', reject: 'Reject', 'accept-new': 'Accept New', ignore: 'Ignore' },
  remote_sessions: { true: 'Enabled', false: 'Disabled' },
  'terminal.ligatures': { true: 'Enabled', false: 'Disabled' },
  'terminal.webgl': { true: 'Enabled', false: 'Disabled' },
  'ssh.AddressFamily': { any: 'Any', inet: 'IPv4', inet6: 'IPv6' },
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

/** Formats a setting value; `method` is the effective authentication method, under which automatic authentication without identity files uses OpenSSH's default keys. */
export function format(path: string, value: unknown, method?: unknown): string {
  if (value === undefined) return '';
  if (value === null) return 'Built-in';
  if (path === 'auth.agent') return value === true ? 'SSH_AUTH_SOCK' : value === false ? 'None' : String(value);
  if (value === 'prompt' && (path === 'auth.password' || path === 'auth.passphrase')) return labels.secret.prompt;
  if (typeof value === 'boolean') return (labels[path] ?? labels.boolean)[String(value)];
  if (Array.isArray(value)) return value.length ? value.join(', ') : path === 'auth.key_files' && method === 'auto' ? 'OpenSSH Default' : 'None';
  if (value && typeof value === 'object') {
    return 'file' in value ? `${labels.secret.file} ${value.file}` : labels.secret.literal;
  }
  if (path === 'terminal.font') return value === '' ? 'System Default' : String(value);
  return labels[path]?.[String(value)] ?? String(value);
}

export function formatCommand(args: string[]): string {
  const quote = (arg = '') => /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
  const lines: string[][] = [['ssh']];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['-o', '-i', '-D', '-p'].includes(arg)) lines.push([arg, quote(args[++i])]);
    else if (['-F', '-e', '-l'].includes(arg)) lines.at(-1)!.push(arg, quote(args[++i]));
    else lines.at(-1)!.push(quote(arg));
  }
  return lines.map((line, i) => (i ? '  ' : '') + line.join(' ')).join(' \\\n');
}


