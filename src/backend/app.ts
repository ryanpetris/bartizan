import { z } from 'zod';
import { Core, type CoreEvent } from '../main/core';
import type { Browsers } from '../main/browser';
import type { Capabilities, Connection, Event, Settings, State } from '../shared';

// Only renderer operations cross the generic IPC channel. Browser control, staged
// download paths, and VNC credentials stay on their dedicated main-process paths.
const operations = new Set([
  'capabilities', 'report-error', 'clear-errors', 'reload-config', 'settings', 'profile-draft',
  'validate-profile', 'profile-connect', 'profile-save', 'details', 'connect', 'disconnect',
  'remove-connection', 'reconnect', 'helper-message', 'resume-remote-sessions', 'kill-remote-session',
  'file', 'new-files', 'close-files', 'new-terminal', 'reconnect-terminal', 'close-terminal',
  'input', 'acknowledge', 'resize', 'answer', 'new-vnc', 'reconnect-vnc', 'close-vnc', 'stop-vnc',
  'transfer-queue', 'transfer-answer', 'transfer-cancel', 'transfer-retry', 'transfer-clear',
]);

type Handler = (...args: any[]) => unknown;
type BackendExtension = {
  create?(info: Connection, request: Browsers['request'], changed: () => void): Browsers;
  state(): Pick<State, 'workspaces' | 'challenges'>;
  answer(id: string, value: unknown): boolean;
  replay(): void;
  close(): void;
};
type BackendOptions = {
  config: string;
  capabilities: Capabilities;
  send(event: Event): void;
  appearance?(settings: Settings): void;
  extend?(context: {
    connections: Map<string, Browsers>;
    handle(name: string, handler: Handler): void;
    serialize<T>(work: () => Promise<T>): Promise<T>;
    terminalConnection(id: unknown): string;
    reportError(source: string, message: string, connectionId?: string, label?: string): void;
  }): BackendExtension;
};

export async function createBackend(options: BackendOptions) {
  const { config, send, capabilities } = options;
  const connections = new Map<string, Browsers>();
  const handlers = new Map<string, Handler>();
  let current: State;
  let closed = false, syncing = false;
  let queue = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const result = queue.then(() => {
      if (closed) throw new Error('Backend is closed');
      return work();
    });
    queue = result.then(() => {}, () => {});
    return result;
  };
  const terminalConnection = (id: unknown) => {
    const key = z.string().parse(id);
    const terminal = current.terminals.find(entry => entry.id === key);
    if (!terminal) throw new Error('Terminal is closed');
    return terminal.connectionId;
  };
  const reportError = (source: string, message: string, connectionId?: string, label?: string) => {
    if (!closed) void core.request('report-error', [{ source, message, connectionId, label }]).catch(console.error);
  };
  const state = (): State => {
    const desktop = extension?.state();
    return {
      ...current,
      connections: current.connections.map(info => {
        const downloads = connections.get(info.id)?.downloads;
        return downloads ? { ...info, downloads } : info;
      }),
      workspaces: desktop?.workspaces ?? [],
      challenges: [...current.challenges, ...(desktop?.challenges ?? [])],
    };
  };
  const changed = () => { if (!closed && !syncing) send({ type: 'state', state: state() }); };
  const sync = (next: State) => {
    // Dropping a route can end applications and prompts. Publish their changes
    // together with all connections in this update.
    syncing = true;
    const previous = current?.settings.ui;
    current = { ...next, connections: [] };
    const removed = new Set(connections.keys());
    for (const { proxyPort, ...info } of next.connections as (Connection & { proxyPort?: number })[]) {
      current.connections.push(info);
      removed.delete(info.id);
      let browser = connections.get(info.id);
      if (!browser && extension?.create) {
        browser = extension.create(info, (method, ...args) => core.request(method, [info.id, ...args]), changed);
        connections.set(info.id, browser);
      }
      browser?.sync(info, proxyPort);
    }
    for (const id of removed) {
      const browser = connections.get(id)!;
      connections.delete(id);
      void browser.closeConnection().catch(console.error);
    }
    syncing = false;
    if (previous?.theme !== next.settings.ui.theme || previous?.color_mode !== next.settings.ui.color_mode) options.appearance?.(next.settings);
  };
  const receive = (event: CoreEvent) => {
    if (closed) return;
    switch (event.type) {
      case 'state':
        sync(event.state);
        changed();
        return;
      case 'open-saved': {
        const { connectionId, key, tab } = event;
        void serialize(async () => connections.get(connectionId)?.openSaved(key, tab))
          .catch(error => reportError('session', String(error), connectionId));
        return;
      }
      case 'publish-progress':
        for (const browser of connections.values()) if (browser.progress(event.id, event.bytes)) break;
        return;
      case 'transport':
        if (event.error && current) {
          sync({
            ...current,
            challenges: [],
            connections: current.connections.map(({ fileSession, ...info }) => ({ ...info, status: 'closed' })),
            terminals: current.terminals.map(info => ({ ...info, status: 'closed' })),
            vncs: current.vncs.map(info => ({ ...info, status: 'closed' })),
          });
          changed();
        }
        break;
      case 'helper':
        connections.get(event.connectionId)?.receive(event.message);
        break;
    }
    send(event);
  };
  const starting = Core.start(config, capabilities, receive);
  const extension = options.extend?.({ connections, handle: (name, handler) => handlers.set(name, handler), serialize, terminalConnection, reportError });
  const core = await starting;
  const initial = (await core.snapshot()).find(event => event.type === 'state')!.state;
  sync(initial);
  return {
    state,
    async attach() {
      await core.request('attach');
      extension?.replay();
    },
    detach() { if (!closed) void core.request('detach').catch(console.error); },
    readVnc(connectionId: string, id: string, attempt: string) {
      return core.request('read-vnc', [connectionId, id, attempt]);
    },
    writeVnc(connectionId: string, id: string, attempt: string, data: Uint8Array) {
      return core.request('write-vnc', [connectionId, id, attempt], data instanceof Uint8Array ? data : undefined);
    },
    async request(method: string, args: unknown[]) {
      if (closed) throw new Error('Backend is closed');
      const handler = handlers.get(method);
      if (handler) return handler(...args);
      if (!operations.has(method)) throw new Error(`Unsupported operation: ${method}`);
      if (method === 'connect') {
        const target = args[0] as { profileId?: string; tab?: string };
        if (target?.profileId && target.tab) {
          const existing = current.connections.find(c => c.profileId === target.profileId && c.status === 'connected');
          if (existing && connections.get(existing.id)?.showingSaved(target.tab)) return existing.id;
        }
      }
      if (method === 'answer' && extension?.answer(z.string().parse(args[0]), args[1])) return;
      return core.request(method, args);
    },
    async close() {
      closed = true;
      await queue;
      extension?.close();
      try { await Promise.all([...connections.values()].map(browser => browser.closeConnection())); }
      finally { await core.close(); }
    },
  };
}
