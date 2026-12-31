export type ConnectionInfo = {
  status: 'connecting' | 'connected' | 'closed'; exitCode?: number; username: string;
  duration?: string; endpoints?: string;
  kex?: string; hostKey?: string; cipher?: string; mac?: string; compression?: string;
};
