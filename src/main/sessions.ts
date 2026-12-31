import { randomUUID } from 'node:crypto';
import { HelperMessages } from '../helper-messages';
import type { ConnectTarget } from '../shared';
import type { Configuration } from '../core/configuration';
import { resolveSpec, specSchema, type Spec } from '../core/config';
import { ConnectionController, destination } from './connection';
import type { Challenges } from './challenges';
import type { TerminalController } from './terminal';

type Selection = { connection?: ConnectionController; overrides: Spec; profileId?: string; direct?: Spec };

/** Routes requests and collects snapshots; each controller owns its connection's resources. */
export class Sessions {
  readonly terminals = new Map<string, TerminalController>();
  readonly entries = new Map<string, ConnectionController>();
  readonly messages = new HelperMessages(async (id, message) => { await this.get(id).sendHelperMessage(message); });
  added?: (connection: ConnectionController) => void;
  /** Clients receiving terminal output, each acknowledging what it has processed. */
  private clients = new Set<string>();
  constructor(private challenges: Challenges, private changed: () => void,
    private data: (id: string, chunk: string) => void, private sshFailure: (message: string | undefined, connectionId: string, label: string) => void,
    private configuration: Configuration) {}
  get(id: string) {
    const connection = this.entries.get(id);
    if (!connection) throw new Error('Unknown connection');
    return connection;
  }
  terminalOwner(id: string) { return this.terminals.get(id)?.connection; }
  vnc(connectionId: string, id: string) {
    const vnc = this.get(connectionId).vncs.get(id);
    if (!vnc) throw new Error('VNC tab does not belong to this connection');
    return vnc;
  }
  /** Starts counting a client's output afresh, as for a page that has just loaded. */
  attach(client: string) {
    this.clients.add(client);
    for (const terminal of this.terminals.values()) { terminal.unprocessed.set(client, 0); terminal.pace(); }
  }
  detach(client: string) {
    this.clients.delete(client);
    for (const terminal of this.terminals.values()) { terminal.unprocessed.delete(client); terminal.pace(); }
    if (client === 'desktop') {
      for (const connection of this.entries.values()) for (const vnc of connection.vncs.values()) vnc.stop();
      this.changed();
    }
  }
  /** Records output sent to every attached client. */
  sent(id: string, size: number) {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    for (const client of this.clients) terminal.unprocessed.set(client, (terminal.unprocessed.get(client) ?? 0) + size);
    terminal.pace();
  }
  processed(client: string, id: string, size: number) {
    const terminal = this.terminals.get(id), unprocessed = terminal?.unprocessed.get(client);
    if (!terminal || unprocessed === undefined) return;
    terminal.unprocessed.set(client, Math.max(0, unprocessed - size));
    terminal.pace();
  }
  behind(client: string, id: string, limit: number) {
    return (this.terminals.get(id)?.unprocessed.get(client) ?? 0) > limit;
  }
  /** Prefer a live connection if changed defaults bring multiple destinations together. */
  select(input: ConnectTarget): Selection {
    const profileId = 'profileId' in input ? input.profileId : undefined;
    const overrides = profileId ? {} : specSchema.parse(input);
    const direct = profileId ? undefined : resolveSpec(this.configuration.catalog, undefined, overrides);
    const target = direct && destination(direct);
    const same = [...this.entries.values()].filter(connection => profileId ? connection.info.profileId === profileId : connection.destination === target);
    const connection = same.find(connection => connection.info.status !== 'closed') ?? same[0];
    return { connection, overrides, profileId, direct };
  }
  async create({ connection, overrides, profileId, direct }: Selection,
    { initialTerminal = true, filesOnly = false, resolved }: { initialTerminal?: boolean; filesOnly?: boolean; resolved?: Spec } = {}): Promise<string> {
    if (connection && connection.info.status !== 'closed') {
      if (initialTerminal) connection.openInitialTerminal();
      return connection.info.id;
    }
    const id = connection?.info.id ?? randomUUID();
    const created = !connection;
    if (!connection) {
      connection = new ConnectionController(id, overrides, profileId, this.configuration, this.challenges,
        this.changed, this.data, this.sshFailure, message => this.messages.publish(id, message), this.terminals, direct ?? resolved);
      connection.chosen = Boolean(direct);
      this.entries.set(id, connection);
      this.added?.(connection);
    }
    try { await connection.connect(initialTerminal, filesOnly); }
    catch (error) { if (created) { await connection.dispose(); this.entries.delete(id); this.changed(); } throw error; }
    return id;
  }
  async remove(id: string) {
    const connection = this.entries.get(id);
    if (!connection) return;
    if (connection.info.status !== 'closed') throw new Error('Disconnect before removing a connection');
    await connection.dispose(); this.entries.delete(id); this.changed();
  }
  async close() { await Promise.all([...this.entries.values()].map(connection => connection.dispose())); this.entries.clear(); }
}
