export type ConnectionInfo = {
  status: 'connecting' | 'connected' | 'closed'; exitCode?: number; username: string;
  duration?: number; localAddress?: string; remoteAddress?: string;
  server?: string; fingerprint?: string;
  authentication?: 'none' | 'publickey' | 'password' | 'keyboard-interactive'; multiStep?: boolean;
  kex?: string; hostKey?: string; cipher?: string; mac?: string | null; compression?: string;
};
