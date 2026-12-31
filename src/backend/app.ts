import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadCatalog, settingsFile, resolveSpec, redactSpec, portSchema, type Catalog } from '../core/config';
import { Challenges } from '../main/challenges';
import { Files } from './files';
import type { ConnectionController } from '../main/connection';
import { Sessions } from '../main/sessions';
import { maxPtyDimension } from '../main/terminal';
import { Configuration } from '../core/configuration';
import { Errors, errorMessageLimit } from '../core/errors';
import { vncDestinationSchema } from '../main/vnc';
import { type Capabilities, type Settings, type SettingsPatch, type State, type Event } from '../shared';
import { profileDraft, profileChangesSchema, profileSaveSchema, prepareProfile, saveProfile, saveHostKey, saveSettings, resolveDraft, draftSpec, type Draft } from '../core/profiles';

export type Handler = (...args: any[]) => unknown;
export type BackendExtension = {
  state(): Pick<State, 'workspaces'> & { challenges: State['challenges'] };
  answer(id: string, value: unknown): boolean;
  replay(): void;
  close(): void;
};
export type BackendOptions = {
  config: string;
  capabilities: Capabilities;
  send(event: Event): void;
  appearance?(settings: Settings): void;
  extend?(context: { sessions: Sessions; send(event: Event): void; handle(name: string, handler: Handler): void; serialize<T>(work: () => Promise<T>): Promise<T>; terminalConnection(id: unknown): string; reportError(source: string, message: string, connectionId?: string, label?: string): void }): BackendExtension;
};
export async function createBackend(options: BackendOptions) {
  const { config, send, capabilities } = options;
  const handlers = new Map<string, Handler>();
  const handle = (name: string, handler: Handler) => { handlers.set(name, handler); };
  const failures = new Set<string>();
  const initial = await loadCatalog(config, { startup: true, onError: message => failures.add(message) });
  let configError = failures.size ? [...failures].join('\n') : undefined;
  if (configError) console.error(configError);
  const configuration = new Configuration(initial);
  const publicConfig = ({ root, settings, defaults, profiles }: Catalog) => ({
    file: settingsFile(root), settings, defaults: redactSpec(defaults),
    profiles: profiles.map(({ id, tags, spec, tabs, default_tab }) => {
      const available = Object.entries(tabs ?? {}).filter(([, tab]) =>
        tab.type === 'terminal' || tab.type === 'files' || (tab.type === 'vnc' ? capabilities.vnc : capabilities.embeddedBrowser));
      return {
        id, tags, spec: redactSpec(spec),
        ...(tabs && { tabs: available.map(([id, tab]) => ({
          id, name: tab.name ?? id, type: tab.type, ...(tab.type === 'application' && tab.builtin && { builtin: tab.builtin }),
        })) }),
        ...(default_tab && available.some(([key]) => key === default_tab) && { default_tab }),
      };
    }),
  });
  let published = publicConfig(initial);
  const publish = (catalog: Catalog) => {
    published = publicConfig(catalog);
    configuration.publish(catalog);
    options.appearance?.(catalog.settings);
  };
  const errors = new Errors(log => send({ type: 'errors', log }));
  const reportError = (source: string, message: string, connectionId?: string, label?: string) => errors.report({ source, message, connectionId, label: connectionId ? label ?? sessions.entries.get(connectionId)?.info.label : 'App' });
  const state = (): State => {
    errors.sync(configError);
    const desktop = extension?.state();
    const connections = [...sessions.entries.values()];
    return {
      ...published, capabilities, configError,
      connections: connections.map(connection => connection.info),
      terminals: connections.flatMap(connection => [...connection.terminals.values()].map(terminal => terminal.info)),
      files: connections.flatMap(connection => [...connection.files.values()]),
      vncs: connections.flatMap(connection => [...connection.vncs.values()].map(vnc => vnc.info)),
      workspaces: desktop?.workspaces ?? [],
      challenges: [...challenges.challenges, ...(desktop?.challenges ?? [])],
    };
  };
  const changed = () => {
    if (closed) return;
    send({ type: 'state', state: state() });
  };
  const challenges = new Challenges(changed, changed, (message, id) => reportError('credentials', message, id),
    (id, spec, publicKey) => serialize(async () => {
      publish(await saveHostKey(configuration.catalog, id, spec, publicKey));
      changed();
    }));

  const sessions = new Sessions(challenges, changed,
    (id, data) => { sessions.sent(id, data.length); send({ type: 'data', id, data }); },
    (message, connectionId, label) => errors.setCurrent(`ssh:${connectionId}`, message === undefined ? undefined : { source: 'ssh', message, connectionId, label }), configuration);
  sessions.messages.listen(event => send({ type: 'helper', ...event }));
  let closed = false;
  let connecting = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const result = connecting.then(() => { if (closed) throw new Error('Backend is closed'); return work(); }); connecting = result.then(() => {}, () => {}); return result;
  };
  // Check in queue order so a preceding Disconnect is visible. Wait outside the queue and look up the target again.
  const afterDisconnect = async <C extends { connection?: ConnectionController }, T>(find: () => C, work: (entry: C) => Promise<T>): Promise<T> => {
    for (;;) {
      const result = await serialize(async () => {
        const entry = find(), closing = entry.connection?.closing;
        return closing ? { closing } : { value: await work(entry) };
      });
      if (!result.closing) return result.value;
      await result.closing;
    }
  };
  const terminalConnection = (id: unknown) => {
    const connection = sessions.terminalOwner(z.string().parse(id));
    if (!connection) throw new Error('Terminal is closed');
    return connection.info.id;
  };
  const desktopVnc = () => { if (!capabilities.vnc) throw new Error('VNC is available only in the desktop app'); };
  const vnc = (connectionId: unknown, id: unknown) => {
    desktopVnc();
    return sessions.vnc(z.string().uuid().parse(connectionId), z.string().uuid().parse(id));
  };
  handle('new-vnc', (connectionId: unknown, destination: unknown) => {
    desktopVnc();
    const owner = z.string().uuid().parse(connectionId), target = vncDestinationSchema.parse(destination === undefined ? {} : destination);
    return serialize(async () => sessions.get(owner).newVnc(target));
  });
  handle('reconnect-vnc', (connectionId: unknown, id: unknown) => {
    const entry = vnc(connectionId, id);
    return afterDisconnect(() => entry, async () => { if (entry.connection.vncs.get(entry.info.id) === entry) await entry.connection.reconnectVnc(entry.info.id); });
  });
  handle('close-vnc', (connectionId: unknown, id: unknown) => { vnc(connectionId, id).close(); });
  handle('stop-vnc', (connectionId: unknown, id: unknown, attempt: unknown) => {
    const entry = vnc(connectionId, id), token = z.string().uuid().parse(attempt);
    // A viewer closing after reconnect must not close the replacement channel.
    if (entry.info.attempt === token) { entry.stop(); changed(); }
  });

  const errorSchema = z.strictObject({ source: z.string().min(1).max(64), message: z.string().min(1).max(errorMessageLimit), connectionId: z.string().max(256).optional(), label: z.string().max(4096).optional() });
  handle('report-error', (input: unknown) => {
    const entry = errorSchema.parse(input);
    reportError(entry.source, entry.message, entry.connectionId, entry.label);
  });
  handle('clear-errors', () => errors.clear());
  handle('reload-config', () => serialize(async () => {
    try {
      const next = await loadCatalog(config);
      configError = undefined;
      publish(next);
    } catch (error) { configError = String(error); throw error; }
    finally { changed(); }
  }));
  handle('settings', (patch: unknown) => serialize(async () => {
    publish(await saveSettings(configuration.catalog, patch as SettingsPatch));
    changed();
  }));
  // Each client keeps its latest form draft.
  const drafts = new Map<string, { token: string; draft: Promise<Draft> }>();
  let client = 'desktop';
  const files = new Files();
  handle('file', (id: unknown, request: unknown) => {
    if (id === null) {
      if (!capabilities.localFiles) throw new Error('Local files require the desktop app');
      return files.run(client, request);
    }
    const session = z.uuid().parse(id);
    const remote = [...sessions.entries.values()].find(entry => entry.info.fileSession === session)?.remoteFiles;
    if (!remote) throw new Error('SSH connection closed');
    return remote.run(client, request);
  });
  handle('new-files', (id: unknown, directory: unknown, local: unknown) =>
    sessions.get(z.uuid().parse(id)).newFiles(z.string().optional().parse(directory), undefined, capabilities.localFiles ? z.string().optional().parse(local) : undefined));
  handle('close-files', (id: unknown, tab: unknown) => {
    sessions.get(z.uuid().parse(id)).files.delete(z.uuid().parse(tab));
    changed();
  });
  const getDraft = (token: string, owner: string) => {
    const current = drafts.get(owner);
    if (current?.token !== token) throw new Error('Profile draft expired; reopen the profile');
    return current.draft;
  };
  handle('profile-draft', async (profileId: unknown) => {
    const id = z.string().min(1).optional().parse(profileId);
    const current = { token: randomUUID(), draft: profileDraft(configuration.catalog, id) };
    drafts.set(client, current);
    const draft = await current.draft;
    const { tags = [], tabs, default_tab, ...spec } = draft.profile ?? {};
    return { token: current.token, id, file: draft.file, spec: redactSpec(spec), tags };
  });
  handle('validate-profile', async (input: unknown) => {
    const owner = client;
    const changes = await profileChangesSchema.parseAsync(input);
    const draft = await getDraft(changes.token, owner);
    resolveDraft(configuration.catalog, draft, changes);
  });
  handle('profile-connect', (input: unknown) => { const owner = client; return serialize(async () => {
    const changes = await profileChangesSchema.parseAsync(input);
    const draft = await getDraft(changes.token, owner);
    if (draft.id) throw new Error('Save the profile before connecting');
    return sessions.create({ overrides: draftSpec(draft, changes) });
  }); });
  handle('profile-save', (input: unknown) => { const owner = client; return serialize(async () => {
    const { id, connect, ...changes } = await profileSaveSchema.parseAsync(input);
    const draft = await getDraft(changes.token, owner);
    if (draft.id && connect) throw new Error('Save the profile before connecting');
    const prepared = await prepareProfile(configuration.catalog, draft, changes, id);
    const spec = connect ? resolveSpec(prepared.catalog, prepared.id, {}) : undefined;
    saveProfile(draft, prepared);
    publish(prepared.catalog);
    const result: import('../shared').ProfileSaveResult = { profileId: prepared.id };
    changed();
    if (spec) {
      try { result.connectionId = await sessions.create(sessions.select({ profileId: prepared.id }), { resolved: spec }); }
      catch (error) { result.connectionError = String(error); }
    }
    return result;
  }); });
  handle('details', (id: unknown) => sessions.get(z.string().parse(id)).details());
  const targetSchema = z.union([z.strictObject({ profileId: z.string().min(1), tab: z.string().optional() }), z.strictObject({ host: z.string(), user: z.string().optional(), port: portSchema.optional() })]);
  handle('connect', (input: unknown) => {
    const target = targetSchema.parse(input);
    if (!('profileId' in target)) return afterDisconnect(() => sessions.select(target), selection => sessions.create(selection));
    return afterDisconnect(() => {
      const profile = published.profiles.find(p => p.id === target.profileId);
      const key = target.tab ?? profile?.default_tab;
      if (key !== undefined && !profile?.tabs?.some(tab => tab.id === key)) throw new Error('Unknown or unavailable saved tab');
      return { ...sessions.select(target), key };
    }, async selection => {
      const { key } = selection;
      if (key === undefined) return sessions.create(selection);
      const tab = configuration.catalog.profiles.find(p => p.id === target.profileId)!.tabs![key];
      const id = await sessions.create(selection, { initialTerminal: false, filesOnly: tab.type === 'files' });
      const connection = sessions.get(id);
      if (!target.tab && connection.hasTabs) return id;
      const launch = () => connection.openSavedTab(key, tab);
      if (connection.info.status === 'connecting') {
        connection.pendingTabs.set(key, () => { void serialize(launch).catch(error => reportError('session', String(error), id)); });
      } else await launch();
      return id;
    });
  });
  const disconnect = (id: string) => sessions.entries.get(id)?.disconnect() ?? Promise.resolve();
  handle('disconnect', async (id: unknown) => {
    // Serialize the state change, but let other connections run while this one drains uploads.
    const { done } = await serialize(async () => ({ done: disconnect(z.string().parse(id)) }));
    return done;
  });
  handle('remove-connection', (input: unknown) => {
    const id = z.string().parse(input);
    return afterDisconnect(() => ({ connection: sessions.entries.get(id) }), () => sessions.remove(id));
  });
  handle('reconnect', (input: unknown) => {
    const id = z.string().parse(input);
    return afterDisconnect(() => ({ connection: sessions.get(id) }), async ({ connection }) => {
      if (connection.info.status !== 'connecting') await connection.connect(false);
      return id;
    });
  });
  handle('helper-message', (id: unknown, message: unknown) => sessions.messages.send(z.string().parse(id), z.object({ type: z.literal('sessions.refresh') }).parse(message)));
  handle('resume-remote-sessions', (id: unknown, keys: unknown, takeover: unknown) => sessions.get(z.string().parse(id)).resumeRemoteSessions(z.array(z.string().max(8192)).parse(keys), z.boolean().parse(takeover)));
  handle('kill-remote-session', (id: unknown, key: unknown) => sessions.get(z.string().parse(id)).killRemoteSession(z.string().max(8192).parse(key)));
  handle('new-terminal', (id: unknown) => serialize(async () => sessions.get(z.string().parse(id)).newTerminal()));
  handle('reconnect-terminal', (input: unknown) => {
    const id = z.string().parse(input);
    return afterDisconnect(() => ({ connection: sessions.terminalOwner(id) }), async ({ connection }) => connection?.reconnectTerminal(id));
  });
  handle('close-terminal', (id: unknown) => serialize(async () => sessions.terminals.get(z.string().parse(id))?.close()));
  handle('answer', (id: unknown, value: unknown) => {
    const challengeId = z.string().parse(id);
    if (extension?.answer(challengeId, value)) return;
    const connectionId = challenges.answer(challengeId, value);
    if (value === null && connectionId) void serialize(() => disconnect(connectionId)).catch(error => { if (!closed) reportError('ssh', String(error), connectionId); });
  });
  handle('capabilities', () => capabilities);
  handle('input', (id, data, attempt) => {
    if (typeof id !== 'string' || typeof data !== 'string' || attempt !== undefined && typeof attempt !== 'string') throw new Error('Invalid terminal input');
    const terminal = sessions.terminals.get(id);
    if (!terminal) throw new Error('Terminal session is closed');
    return terminal.input(data, attempt);
  });
  handle('acknowledge', (id, size) => { if (typeof id !== 'string' || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid acknowledgement'); sessions.processed(client, id, size); });
  const ptyDimension = (value: number) => Number.isInteger(value) && value >= 1 && value <= maxPtyDimension;
  handle('resize', (id, cols, rows, repaint) => { if (typeof id !== 'string' || !ptyDimension(cols) || !ptyDimension(rows)) throw new Error('Invalid terminal size'); sessions.terminals.get(id)?.resize(cols, rows, repaint === true); });
  const extension = options.extend?.({ sessions, send, handle, serialize, terminalConnection, reportError });
  options.appearance?.(initial.settings);
  return {
    state,
    snapshot: (): Event[] => [{ type: 'state', state: state() }, { type: 'errors', log: errors.snapshot(), initial: true }],
    replay: () => extension?.replay(),
    readVnc(connectionId: unknown, id: unknown, attempt: unknown) {
      if (closed) throw new Error('Backend is closed');
      return vnc(connectionId, id).readViewer(z.string().uuid().parse(attempt));
    },
    writeVnc(connectionId: unknown, id: unknown, attempt: unknown, data: Uint8Array) {
      if (closed) throw new Error('Backend is closed');
      return vnc(connectionId, id).write(z.string().uuid().parse(attempt), data);
    },
    async request(method: string, args: unknown[], owner = 'desktop') {
      if (closed) throw new Error('Backend is closed');
      const handler = handlers.get(method);
      if (!handler) throw new Error(`Unsupported operation: ${method}`);
      client = owner;
      return handler(...args);
    },
    /** Starts counting a client's unacknowledged terminal output from zero, and pacing terminals to it. */
    attach(owner: string) { sessions.attach(owner); },
    behind: (owner: string, id: string, limit: number) => sessions.behind(owner, id, limit),
    /** Stops counting a client's terminal output and pacing terminals to it. */
    detach(owner: string) {
      void files.release(owner);
      for (const entry of sessions.entries.values()) void entry.remoteFiles?.release(owner);
      sessions.detach(owner);
    },
    release(owner: string) { drafts.delete(owner); },
    async close() { closed = true; await connecting; extension?.close(); await files.release(); await sessions.close(); challenges.close(); },
  };
}
export type Backend = Awaited<ReturnType<typeof createBackend>>;
