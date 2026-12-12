import type { Spec } from './core/config';

export type SectionId = 'connection' | 'authentication' | 'host-keys' | 'terminal' | 'ssh' | 'algorithms';
export type Method = NonNullable<NonNullable<Spec['auth']>['method']>;
type Definition = {
  kind?: 'choice' | 'list' | 'secret' | 'agent' | 'font';
  choices?: readonly string[];
  boolean?: boolean;
  methods?: readonly Method[];
  number?: readonly [number, number];
  numeric?: boolean;
  /** Whether a number field has buttons that step it. */
  steps?: boolean;
  unit?: string;
  mono?: boolean;
  /** An empty value is a value of its own, shown with this placeholder. */
  empty?: string;
  placeholder?: string;
  browse?: boolean;
  required?: string;
};

const algorithm = { mono: true, empty: 'OpenSSH Default' };
type Field = readonly [path: string, label: string, section: SectionId, editor: Definition];

/** Editable profile fields in display order. */
export const settings = [
  ['host', 'Host', 'connection', { mono: true }],
  ['label', 'Label', 'connection', {}],
  ['username', 'Username', 'connection', { mono: true, empty: '' }],
  ['port', 'Port', 'connection', { number: [1, 65535], steps: false }],
  ['auth.method', 'Method', 'authentication', { kind: 'choice', choices: ['auto', 'agent', 'key', 'password', 'keyboard-interactive'] }],
  ['auth.identity_files', 'Identity Files', 'authentication', { kind: 'list', placeholder: 'Path', browse: true, methods: ['auto', 'key'] }],
  ['auth.agent', 'Agent', 'authentication', { kind: 'agent', methods: ['auto', 'agent'] }],
  ['auth.password', 'Password', 'authentication', { kind: 'secret', methods: ['auto', 'password'] }],
  ['auth.passphrase', 'Key Passphrase', 'authentication', { kind: 'secret', methods: ['auto', 'key'] }],
  ['host_keys.policy', 'Policy', 'host-keys', { kind: 'choice', choices: ['ask', 'strict', 'accept-new', 'off'] }],
  ['host_keys.fingerprints', 'Fingerprints', 'host-keys', { kind: 'list', placeholder: 'Fingerprint', required: 'Add at least one fingerprint' }],
  ['host_keys.public_keys', 'Public Keys', 'host-keys', { kind: 'list', placeholder: 'Public key', required: 'Add at least one public key' }],
  ['remote_sessions', 'Remote Sessions', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.font', 'Font', 'terminal', { kind: 'font' }],
  ['terminal.font_size', 'Font Size', 'terminal', { number: [8, 32], unit: 'px' }],
  ['terminal.ligatures', 'Ligatures', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.webgl', 'WebGL Rendering', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.scrollback', 'Scrollback', 'terminal', { number: [0, 100000], unit: 'lines' }],
  ['ssh.ConnectTimeout', 'Connection Timeout', 'ssh', { numeric: true }],
  ['ssh.ServerAliveInterval', 'Server Keepalive Interval', 'ssh', { numeric: true }],
  ['ssh.ServerAliveCountMax', 'Max Unanswered Keepalives', 'ssh', { numeric: true }],
  ['ssh.ForwardAgent', 'Forward SSH Agent', 'ssh', { kind: 'choice', boolean: true }],
  ['ssh.Compression', 'Compression', 'ssh', { kind: 'choice', boolean: true }],
  ['ssh.TCPKeepAlive', 'TCP Keepalive', 'ssh', { kind: 'choice', boolean: true }],
  ['ssh.AddressFamily', 'Address Family', 'ssh', { kind: 'choice', choices: ['any', 'inet', 'inet6'] }],
  ['ssh.LogLevel', 'Log Level', 'ssh', { mono: true }],
  ['ssh.KexAlgorithms', 'Key Exchange Algorithms', 'algorithms', algorithm],
  ['ssh.Ciphers', 'Ciphers', 'algorithms', algorithm],
  ['ssh.MACs', 'MAC Algorithms', 'algorithms', algorithm],
  ['ssh.HostKeyAlgorithms', 'Host Key Algorithms', 'algorithms', algorithm],
  ['ssh.PubkeyAcceptedAlgorithms', 'Accepted Public Key Algorithms', 'algorithms', algorithm],
] as const satisfies readonly Field[];
export type ProfileField = typeof settings[number][0];
export const setting = (path: string): Field => settings.find(([key]) => key === path)!;
