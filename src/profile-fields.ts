import type { Spec } from './config-schema';

export type SectionId = 'connection' | 'authentication' | 'host-keys' | 'terminal' | 'ssh';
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

type Field = readonly [path: string, label: string, section: SectionId, editor: Definition];

export const terminalRanges = { font_size: [8, 32], scrollback: [0, 100000] } as const;

/** Editable profile fields in display order. */
export const settings = [
  ['host', 'Host', 'connection', { mono: true }],
  ['name', 'Name', 'connection', {}],
  ['user', 'Username', 'connection', { mono: true, empty: '' }],
  ['port', 'Port', 'connection', { number: [1, 65535], steps: false }],
  ['auth.method', 'Method', 'authentication', { kind: 'choice', choices: ['auto', 'agent', 'key', 'password', 'keyboard-interactive'] }],
  ['auth.key_files', 'Identity Files', 'authentication', { kind: 'list', placeholder: 'Path', browse: true, methods: ['auto', 'key'] }],
  ['auth.agent', 'Agent', 'authentication', { kind: 'agent', methods: ['auto', 'agent'] }],
  ['auth.password', 'Password', 'authentication', { kind: 'secret', methods: ['auto', 'password'] }],
  ['auth.passphrase', 'Key Passphrase', 'authentication', { kind: 'secret', methods: ['auto', 'key'] }],
  ['trust.on_unknown', 'On Unknown', 'host-keys', { kind: 'choice', choices: ['ask', 'reject', 'accept-new', 'ignore'] }],
  ['trust.pinned', 'Public Keys', 'host-keys', { kind: 'list', placeholder: 'Public key', required: 'Add at least one public key' }],
  ['remote_sessions', 'Remote Sessions', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.font', 'Font', 'terminal', { kind: 'font' }],
  ['terminal.font_size', 'Font Size', 'terminal', { number: terminalRanges.font_size, unit: 'px' }],
  ['terminal.ligatures', 'Ligatures', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.webgl', 'WebGL Rendering', 'terminal', { kind: 'choice', boolean: true }],
  ['terminal.scrollback', 'Scrollback', 'terminal', { number: terminalRanges.scrollback, unit: 'lines' }],
  ['ssh.tcp_timeout', 'TCP Timeout (seconds)', 'ssh', { numeric: true }],
  ['ssh.keepalive_interval', 'Keepalive Interval (seconds)', 'ssh', { numeric: true }],
  ['ssh.keepalive_max', 'Max Unanswered Keepalives', 'ssh', { numeric: true }],
  ['ssh.forward_agent', 'Forward SSH Agent', 'ssh', { kind: 'choice', boolean: true }],
  ['ssh.compression', 'Compression', 'ssh', { kind: 'choice', boolean: true }],
] as const satisfies readonly Field[];
export type ProfileField = typeof settings[number][0];
export const setting = (path: string): Field => settings.find(([key]) => key === path)!;
