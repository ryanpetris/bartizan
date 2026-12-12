import { Processes } from './processes';
import { userInfo } from 'node:os';
import { remoteCommand, loginCommand } from './remote-sessions';
import type { HelperMessage, HelperRequest, RemoteSession } from '../helper-messages';
import { RemoteHelper } from './remote-helper';
import { RemoteIntegration } from './remote-integration';
import { resolveSpec, merge, type Spec, type Catalog } from '../core/config';
import { sshHost } from '../core/ssh';
import type { Configuration } from '../core/configuration';
import type { Browsers } from './browser';
import { ApplicationSession } from './application-session';
import { applications, builtins, type ApplicationId, type Connection, type TerminalSession, type VncDestination } from '../shared';
import type { ConnectionInfo } from './connection-info';
import type { Askpass } from './askpass';
import { SshConnection } from './ssh-connection';
import { TerminalController } from './terminal';
import { VncController } from './vnc';

/**
 * Where a connection goes, compared without case, IPv6 spelling, or the difference between an omitted username or port
 * and its default.
 */
export function destination(spec: Spec) {
  const [address, scope] = spec.host!.split('%');
  const host = address!.includes(':') ? new URL(`http://[${address}]`).hostname.slice(1, -1) : sshHost(address!).toLowerCase();
  return JSON.stringify([scope === undefined ? host : `${host}%${scope}`, spec.username || userInfo().username, spec.port ?? 22]);
}
export class ConnectionController {
  readonly terminals = new Map<string, TerminalController>();
  readonly vncs = new Map<string, VncController>();
  readonly remoteSessions = new Map<string, RemoteSession>();
  private readonly remoteTerminals = new Map<string, TerminalController>();
  readonly info: Connection;
  readonly processes = new Processes(snapshot => { this.info.processes = snapshot; this.changed(); });
  spec: Spec;
  private transport?: SshConnection;
  get port() { return this.transport?.port ?? 0; }
  get socket() { return this.transport?.socket ?? ''; }
  get ended() { return this.transport?.ended ?? Promise.resolve(); }
  helper?: RemoteHelper;
  browsers?: Browsers;
  readonly applications = new Map<string, ApplicationSession>();
  private readonly integration = new RemoteIntegration(this);
  private readonly helperUsers = new Set<object>();
  private disposed = false;
  constructor(id: string, private overrides: Spec, profileId: string | undefined, private configuration: Configuration,
    private directory: string, private askpass: Askpass, private askpassHelper: string, private publish: () => void,
    private data: (id: string, chunk: string) => void, private sshFailure: (message: string | undefined, connectionId: string, label: string) => void,
    private receive: (message: HelperMessage) => void, private terminalIndex: Map<string, TerminalController>) {
    this.spec = resolveSpec(configuration.catalog, profileId, overrides);
    this.info = { id, profileId, label: this.spec.label ?? profileId ?? this.spec.host!, host: this.spec.host!, username: this.spec.username, port: this.spec.port, status: 'closed', terminal: {}, processes: [] };
    this.configure(configuration.catalog);
    configuration.on('changed', this.configure);
  }
  readonly changed = () => this.publish();
  private configure = (catalog: Catalog) => {
    const profile = catalog.profiles.find(profile => profile.id === this.info.profileId);
    this.spec = merge(merge(merge(builtins, catalog.defaults), profile?.spec ?? {}), this.overrides);
    this.info.label = this.spec.label ?? this.info.profileId ?? this.spec.host!;
    this.info.terminal = {
      font: catalog.settings.terminalFont, font_size: catalog.settings.terminalFontSize,
      ligatures: catalog.settings.terminalLigatures, webgl: catalog.settings.terminalWebgl,
      ...this.spec.terminal,
    };
    this.integration.sync(this.spec.remote_sessions ?? catalog.settings.remoteSessionIntegration);
  };
  setHelperNeeded(consumer: object, needed: boolean) {
    if (needed) this.helperUsers.add(consumer);
    else this.helperUsers.delete(consumer);
    this.syncHelper();
  }
  async openApplication(application: ApplicationId) {
    if (!this.browsers) throw new Error('Embedded browsers are unavailable');
    const id = await this.browsers.open(undefined, 'new', false, { name: applications[application].name, application: ApplicationSession.initial(application) });
    const browser = this.browsers.entries.get(id)!;
    browser.application = new ApplicationSession(this, browser, application);
    browser.application.start();
    return id;
  }
  /** Looks for the optional applications on the host, as its login shell finds them or in the user's own programs. */
  private async detect(transport: SshConnection) {
    if (!this.browsers) return;
    const found = await remoteCommand(transport.socket, transport.spec, 'if command -v t3 >/dev/null 2>&1 || { [ -f "$HOME/.local/bin/t3" ] && [ -x "$HOME/.local/bin/t3" ]; }; then echo t3; fi').catch(() => '');
    if (this.transport !== transport || this.info.status !== 'connected') return;
    this.info.installed = found.split('\n').filter((line): line is ApplicationId => line === 't3');
    this.changed();
  }
  private syncHelper() {
    const needed = this.helperUsers.size > 0;
    if (this.info.status !== 'connected') {
      this.helper?.stop(); this.helper = undefined;
    } else if (this.helper) this.helper.setNeeded(needed);
    else if (needed) {
      const helper = new RemoteHelper(this.socket, this.transport!.spec, (message, publishState) => {
        if (this.helper !== helper) return;
        this.receiveHelperMessage(message, publishState);
        this.receive(message);
      }, () => [this.integration.configuration()], record => this.processes.report(record));
      this.helper = helper;
    }
  }
  async sendHelperMessage(message: HelperRequest) {
    if (!this.helper) throw new Error('Remote helper is disconnected');
    await this.helper.send(message);
  }
  async connect(initialTerminal = true): Promise<void> {
    if (this.disposed) throw new Error('Connection is removed');
    if (this.info.status !== 'closed') throw new Error('Disconnect before reconnecting');
    await this.ended;
    if (this.info.status !== 'closed') return;
    this.configure(this.configuration.catalog);
    const spec = resolveSpec(this.configuration.catalog, this.info.profileId, this.overrides);
    Object.assign(this.info, { host: spec.host!, username: spec.username, port: spec.port, status: 'connecting', exitCode: undefined, failure: undefined });
    this.sshFailure(undefined, this.info.id, this.info.label);
    const initial = initialTerminal && !this.terminals.size ? this.allocateTerminal() : undefined;
    if (initial) initial.reconnectOnConnect = true;
    let diagnosticTerminal = initial;
    const transport = this.transport = new SshConnection({ ...spec, host: sshHost(spec.host!) }, this.info.id, this.directory, this.askpass, this.askpassHelper,
      () => {
        diagnosticTerminal = undefined;
        this.info.status = 'connected'; this.integration.sync(this.spec.remote_sessions ?? this.configuration.catalog.settings.remoteSessionIntegration); this.browsers?.sync();
        for (const terminal of this.terminals.values()) if (terminal.reconnectOnConnect) this.startTerminal(terminal);
        for (const vnc of this.vncs.values()) if (vnc.reconnectOnConnect) vnc.start(transport);
        for (const browser of this.browsers?.entries.values() ?? []) { const event = browser.info.application?.event; if (event?.type === 'applications.ended' && event.reason !== 'cancelled') browser.application?.retry(true); }
        void this.detect(transport);
        this.changed();
      },
      (exitCode, failure) => {
        if (exitCode === undefined) return;
        const connecting = this.info.status === 'connecting';
        Object.assign(this.info, { status: 'closed', exitCode, failure: failure?.summary });
        this.disconnected();
        if (failure) {
          if (connecting) this.failVncReconnects(failure.summary);
          this.sshFailure(failure.diagnostic, this.info.id, this.info.label);
        }
        this.changed();
      },
      text => {
        if (!diagnosticTerminal || !this.terminals.has(diagnosticTerminal.info.id)) diagnosticTerminal = [...this.terminals.values()].find(terminal => terminal.reconnectOnConnect);
        if (diagnosticTerminal && this.terminals.has(diagnosticTerminal.info.id)) this.data(diagnosticTerminal.info.id, text);
      });
    try { await transport.start(); }
    catch (error) { this.info.status = 'closed'; initial?.close(); this.disconnected(); this.failVncReconnects(String(error)); this.changed(); throw error; }
    this.changed();
  }
  private allocateTerminal(remoteSession?: TerminalSession['remoteSession']) {
    const terminal = new TerminalController(this, this.data, remoteSession);
    this.terminals.set(terminal.info.id, terminal); this.terminalIndex.set(terminal.info.id, terminal);
    if (remoteSession) this.remoteTerminals.set(remoteSession.key, terminal);
    return terminal;
  }
  terminalEnded(terminal: TerminalController) {
    const key = terminal.info.remoteSession?.key;
    if (key && this.remoteTerminals.get(key) === terminal) this.remoteTerminals.delete(key);
  }
  removeTerminal(terminal: TerminalController) {
    this.terminals.delete(terminal.info.id); this.terminalIndex.delete(terminal.info.id);
  }
  receiveHelperMessage(message: HelperMessage, publishState = true) {
    if (message.type === 'helper.error') { for (const application of this.applications.values()) application.fail(message.message); }
    else if (message.type === 'applications.spawned') this.applications.get(message.launchId)?.receiveSpawned(message);
    else if ('launchId' in message) this.applications.get(message.launchId)?.receive(message);
    const state = this.info.remoteSessions;
    if (!state || message.type.startsWith('applications.')) return;
    if (message.type === 'helper.error') {
      state.loading = false; state.errors = [{ message: message.message }];
    } else if (message.type === 'sessions.snapshot') {
      const covered = new Set(message.sources), failed = new Set(message.errors.map(error => error.source));
      const previous = new Map(this.remoteSessions);
      this.remoteSessions.clear();
      for (const session of message.sessions) this.remoteSessions.set(session.key, { ...session, error: previous.get(session.key)?.error });
      for (const session of previous.values()) if (!covered.has(session.source) && (failed.has(undefined) || failed.has(session.source)) && !this.remoteSessions.has(session.key)) this.remoteSessions.set(session.key, session);
      state.errors = message.errors; state.loading = false;
    } else if (message.type === 'sessions.remove') {
      if (this.remoteSessions.get(message.key)?.source === message.source) this.remoteSessions.delete(message.key);
    } else if (message.type === 'sessions.upsert') {
      const error = this.remoteSessions.get(message.session.key)?.error;
      this.remoteSessions.set(message.session.key, { ...message.session, error });
    }
    if (publishState) { this.publishRemoteSessions(); this.changed(); }
  }
  publishRemoteSessions() {
    if (this.info.remoteSessions) this.info.remoteSessions.sessions = [...this.remoteSessions.values()];
  }
  resumeRemoteSessions(keys: string[], takeover: boolean): string[] {
    if (this.info.status !== 'connected' || !this.integration.active) throw new Error('Session integration is unavailable');
    const opened: string[] = [];
    for (const key of new Set(keys)) {
      const session = this.remoteSessions.get(key);
      if (!session || session.attached && !takeover) continue;
      if (this.remoteTerminals.has(key)) continue;
      const command = takeover ? session.commands.takeover ?? session.commands.resume : session.commands.resume;
      if (!command) continue;
      const id = this.newTerminal(command, { ...session, error: undefined });
      const terminal = this.terminals.get(id)!;
      if (terminal.process) {
        opened.push(id);
        session.error = undefined;
      } else {
        terminal.close();
        session.error = 'Could not open terminal';
      }
    }
    this.changed();
    return opened;
  }
  /** Ends a session on the host; the terminals showing it close as it goes. */
  async killRemoteSession(key: string): Promise<void> {
    if (this.info.status !== 'connected' || !this.integration.active) throw new Error('Session integration is unavailable');
    const session = this.remoteSessions.get(key);
    if (!session?.commands.stop) throw new Error('Session cannot be stopped');
    await remoteCommand(this.socket, this.transport!.spec, session.commands.stop);
    void this.sendHelperMessage({ type: 'sessions.refresh' }).catch(() => {});
  }
  private startTerminal(terminal: TerminalController, command?: string) {
    const key = terminal.info.remoteSession?.key;
    if (key) {
      const other = this.remoteTerminals.get(key);
      if (other && other !== terminal) { terminal.failure('Session is already open in another terminal'); this.changed(); return; }
      this.remoteTerminals.set(key, terminal);
    }
    terminal.start(this.transport!, command);
  }
  private failVncReconnects(message: string) {
    for (const vnc of this.vncs.values()) if (vnc.reconnectOnConnect) vnc.failure(message);
  }
  newVnc(destination: VncDestination) {
    if (this.info.status !== 'connected') throw new Error('Connection is not connected');
    const vnc = new VncController(this, destination);
    this.vncs.set(vnc.info.id, vnc);
    vnc.start(this.transport!);
    return vnc.info.id;
  }
  async reconnectVnc(id: string) {
    const vnc = this.vncs.get(id);
    if (!vnc) throw new Error('VNC tab is closed');
    if (vnc.info.status !== 'closed') return;
    if (this.info.status === 'connected') vnc.start(this.transport!);
    else {
      vnc.reconnectOnConnect = true;
      Object.assign(vnc.info, { status: 'connecting', error: undefined, exitCode: undefined }); this.changed();
      if (this.info.status === 'closed') {
        try { await this.connect(false); }
        catch (error) { if (vnc.reconnectOnConnect) vnc.failure(String(error)); }
      }
    }
  }
  async reconnectTerminal(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.info.status !== 'closed') return;
    if (this.info.status === 'connected') this.startTerminal(terminal);
    else {
      terminal.reconnectOnConnect = true;
      if (this.info.status === 'closed') {
        try { await this.connect(false); }
        catch (error) { if (terminal.reconnectOnConnect) terminal.failure(String(error)); this.changed(); }
      }
    }
  }
  newTerminal(command?: string, remoteSession?: TerminalSession['remoteSession']): string {
    if (this.info.status !== 'connected') throw new Error('Connection is not connected');
    const terminal = this.allocateTerminal(remoteSession);
    this.startTerminal(terminal, command ? loginCommand(command) : undefined);
    return terminal.info.id;
  }
  /** Whether the connection was made from a destination chosen by host, username and port alone. */
  chosen = false;
  /** A chosen connection's destination, of the transport in use or of the next one while disconnected. */
  get destination() {
    if (!this.chosen) return;
    if (this.info.status !== 'closed' && this.transport) return destination(this.transport.spec);
    try { return destination(resolveSpec(this.configuration.catalog, undefined, this.overrides)); } catch { return; }
  }
  details(): Promise<ConnectionInfo> {
    return this.transport?.details() ?? Promise.resolve({ status: this.info.status, username: this.info.username || userInfo().username });
  }
  private disconnected() {
    this.info.installed = undefined;
    this.integration.sync(false);
    for (const application of this.applications.values()) application.fail('Connection disconnected');
    this.syncHelper();
    for (const terminal of this.terminals.values()) terminal.stop(true);
    for (const vnc of this.vncs.values()) vnc.stop(true);
    this.browsers?.sync();
  }
  async disconnect() {
    Object.assign(this.info, { status: 'closed', exitCode: undefined, failure: undefined });
    this.sshFailure(undefined, this.info.id, this.info.label);
    this.disconnected(); this.changed();
    await this.transport?.stop();
  }
  async dispose() {
    this.disposed = true;
    this.configuration.off('changed', this.configure);
    await this.disconnect();
    await this.browsers?.closeConnection();
    for (const terminal of this.terminals.values()) terminal.close();
    for (const vnc of this.vncs.values()) vnc.close();
  }
}
