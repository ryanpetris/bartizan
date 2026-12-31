import type { ApplicationId, Settings } from './shared';

type Secret = 'prompt' | { literal: string; file?: never } | { file: string; literal?: never };
type PublicSecret = 'prompt' | { file: string } | { literal: true };
type Overrides<T> = { [K in keyof T]?: T[K] | null };

type ConnectionSpec<Credential> = {
  name?: string;
  host?: string;
  user?: string | null;
  port?: number | null;
  auth?: Overrides<{
    method: 'auto' | 'agent' | 'key' | 'password' | 'keyboard-interactive';
    key_files: string[];
    agent: boolean | string;
    password: Credential;
    passphrase: Credential;
  }>;
  trust?: Overrides<{ on_unknown: 'ask' | 'reject' | 'accept-new' | 'ignore'; pinned: string[] }>;
  remote_sessions?: boolean | null;
  terminal?: Overrides<Omit<Settings['terminal'], 'color_mode'>>;
  ssh?: Overrides<{
    tcp_timeout: number;
    keepalive_interval: number;
    keepalive_max: number;
    forward_agent: boolean;
    compression: boolean;
  }>;
};

export type Spec = ConnectionSpec<Secret>;
export type PublicSpec = ConnectionSpec<PublicSecret>;
export type SavedTab = { name?: string } & (
  | { type: 'files' | 'terminal' | 'vnc' }
  | { type: 'browser'; url: string }
  | { type: 'application'; url?: string; builtin?: ApplicationId }
);
export type TabSummary = { id: string; name: string; type: SavedTab['type']; builtin?: ApplicationId };
export type PublicProfile = { endpoint: { user: string | null; port: number }; id: string; tags: string[]; spec: PublicSpec; tabs?: TabSummary[]; default_tab?: string };
