import { randomUUID } from 'node:crypto';
import { Files } from '../backend/files';
import type { FilesTab } from '../shared';
import { Processes } from './processes';
import { userInfo } from 'node:os';
import { remoteCommand, loginCommand, terminalCommand } from './remote-sessions';
import type { HelperMessage, HelperRequest, RemoteSession } from '../helper-messages';
import { RemoteHelper } from './remote-helper';
import { RemoteIntegration } from './remote-integration';
import { connectionSettings, resolveSpec, validateConnection, type Spec, type Catalog, type SavedTab } from '../core/config';
import { sshHost } from '../core/ssh';
import type { Configuration } from '../core/configuration';
import type { Browsers } from './browser';
import { ApplicationSession } from './application-session';
import { applications, type ApplicationId, type SavedTabRef, type Connection, type TerminalSession, type VncDestination } from '../shared';
import type { ConnectionInfo } from './connection-info';
import type { Challenges } from './challenges';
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
  return JSON.stringify([scope === undefined ? host : `${host}%${scope}`, spec.user || userInfo().username, spec.port ?? 22]);
}
export class ConnectionController {
  readonly terminals = new Map<string, TerminalController>();
  readonly files = new Map<string, FilesTab>();
  private filesOnly = false;
  remoteFiles?: Files;
  newFiles(directory?: string, saved?: FilesTab['saved'], localDirectory?: string) {
    const existing = saved && [...this.files.values()].find(tab => tab.saved?.id === saved.id);
    if (existing) return existing.id;
    const id = randomUUID();
    this.files.set(id, { id, connectionId: this.info.id, saved, directory, localDirectory });
    this.changed();
    return id;
  }
  readonly vncs = new Map<string, VncController>();
  readonly remoteSessions = new Map<string, RemoteSession>();
  private readonly remoteTerminals = new Map<string, TerminalController>();
  readonly info: Connection;
  readonly processes = new Processes(snapshot => { this.info.processes = snapshot; this.changed(); });
  private transport?: SshConnection;
  get port() { return this.transport?.port ?? 0; }
  get closing() { return this.transport?.closing; }
  helper?: RemoteHelper;
  browsers?: Browsers;
  readonly applications = new Map<string, ApplicationSession>();
  private readonly integration = new RemoteIntegration(this);
  private readonly helperUsers = new Set<object>();
  private disposed = false;
  constructor(id: string, private overrides: Spec, profileId: string | undefined, private configuration: Configuration,
    private challenges: Challenges, private publish: () => void,
    private data: (id: string, chunk: string) => void, private sshFailure: (message: string | undefined, connectionId: string, label: string) => void,
    private receive: (message: HelperMessage) => void, private terminalIndex: Map<string, TerminalController>,
    public spec = resolveSpec(configuration.catalog, profileId, overrides)) {
    this.info = { id, profileId, label: this.spec.name ?? profileId ?? this.spec.host!, host: this.spec.host!, username: this.spec.user ?? undefined, port: this.spec.port ?? undefined, status: 'closed', terminal: {}, processes: [] };
    this.configure();
    configuration.on('changed', this.reload);
  }
  readonly changed = () => this.publish();
  private reload = (catalog: Catalog) => {
    this.spec = connectionSettings(catalog, this.info.profileId, this.overrides);
    this.configure();
  };
  private configure() {
    this.info.label = this.spec.name ?? this.info.profileId ?? this.spec.host!;
    this.info.terminal = this.spec.terminal!;
    this.integration.sync(!this.filesOnly && this.spec.remote_sessions!);
  }
  setHelperNeeded(consumer: object, needed: boolean) {
    if (needed) this.helperUsers.add(consumer);
    else this.helperUsers.delete(consumer);
    this.syncHelper();
  }
  readonly pendingTabs = new Map<string, () => void>();
  get hasTabs() {
    return this.files.size > 0 || this.pendingTabs.size > 0 || this.terminals.size > 0 || this.vncs.size > 0 || [...this.browsers?.entries.values() ?? []].some(b => b.tabs.size);
  }
  private get destinationChanged() {
    return this.transport && (!this.spec.host || destination(this.transport.spec) !== destination(this.spec));
  }
  private checkSavedDestination() {
    if (this.destinationChanged) throw new Error('SSH destination changed. Close saved tabs and reconnect.');
  }
  async openSavedTab(id: string, tab: SavedTab) {
    if (this.info.status !== 'connected') throw new Error('Connection is not connected');
    if (tab.type === 'files') {
      this.checkSavedDestination();
      this.newFiles(tab.directory, { id, name: tab.name });
      return;
    }
    const saved = { id, name: tab.name ?? id };
    this.enableIntegration();
    if (tab.type === 'terminal') {
      const existing = [...this.terminals.values()].find(t => t.info.saved?.id === id);
      if (existing && existing.info.status !== 'closed') return;
      this.checkSavedDestination();
      const terminal = existing ?? this.allocateTerminal();
      terminal.info.saved = saved;
      terminal.info.manual = tab.reconnect === 'manual' || (!!tab.command && !tab.reconnect);
      const command = terminalCommand(tab.directory, tab.command);
      terminal.command = command ? loginCommand(command) : undefined;
      this.startTerminal(terminal);
      return;
    }
    if (tab.type === 'vnc') {
      const existing = [...this.vncs.values()].find(v => v.info.saved?.id === id);
      if (existing && existing.info.status !== 'closed') return;
      this.checkSavedDestination();
      const { host = 'localhost', port = 5900, type, name, username, password, ...preferences } = tab;
      const vnc = existing ?? new VncController(this, { host, port });
      Object.assign(vnc.info, { host, port, saved, preferences });
      vnc.credentials = { username, password };
      this.vncs.set(vnc.info.id, vnc);
      vnc.start(this.transport!);
      return;
    }
    if (!this.browsers) throw new Error('Embedded browsers are unavailable');
    for (const browser of this.browsers.entries.values()) {
      const page = browser.info.tabs.find(t => t.saved?.id === id);
      if (!page) continue;
      const event = browser.info.application?.event;
      if (!page.error && event?.type !== 'applications.ended') return;
      this.checkSavedDestination();
      if (event?.type === 'applications.ended' || (page.error && event?.type === 'applications.ready' && browser.application?.relaunches))
        await browser.application?.retry();
      else if (page.error && !browser.application && tab.url) await browser.action('navigate', page.id, tab.url, true);
      else if (page.error && event?.type === 'applications.ready') await browser.action('reload', page.id);
      return;
    }
    this.checkSavedDestination();
    if (tab.type === 'application' && tab.builtin) await this.openApplication(tab.builtin, saved);
    else {
      const app = tab.type === 'application';
      await this.browsers.open(tab.url, app ? 'new' : undefined, false,
        app ? { name: saved.name, application: { application: 'url' } } : undefined, saved);
    }
  }
  async openApplication(application: ApplicationId, saved?: SavedTabRef) {
    this.enableIntegration();
    if (!this.browsers) throw new Error('Embedded browsers are unavailable');
    const id = await this.browsers.open(undefined, 'new', false, { name: saved?.name ?? applications[application].name, application: ApplicationSession.initial(application) }, saved);
    const browser = this.browsers.entries.get(id)!;
    browser.application = new ApplicationSession(this, browser, application);
    browser.application.start();
    return id;
  }
  /** Looks for the optional applications on the host, as its login shell finds them or in the user's own programs. */
  private async detect(transport: SshConnection) {
    if (!this.browsers) return;
    const found = await remoteCommand(transport, 'if command -v t3 >/dev/null 2>&1 || { [ -f "$HOME/.local/bin/t3" ] && [ -x "$HOME/.local/bin/t3" ]; }; then echo t3; fi').catch(() => '');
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
      const helper = new RemoteHelper(this.transport!, message => {
        if (this.helper !== helper) return;
        this.receiveHelperMessage(message);
        this.receive(message);
      }, () => [this.integration.configuration()], record => this.processes.report(record));
      this.helper = helper;
    }
  }
  async sendHelperMessage(message: HelperRequest) {
    if (!this.helper) throw new Error('Remote helper is disconnected');
    await this.helper.send(message);
  }
  async connect(initialTerminal = true, filesOnly = this.filesOnly): Promise<void> {
    if (this.disposed) throw new Error('Connection is removed');
    if (this.info.status !== 'closed') throw new Error('Disconnect before reconnecting');
    await this.transport?.ended;
    if (this.info.status !== 'closed') return;
    const spec = validateConnection(this.configuration.catalog, this.info.profileId, this.spec);
    if (this.destinationChanged && ([...this.files.values()].some(tab => tab.saved) || [...this.terminals.values(), ...this.vncs.values()].some(t => t.info.saved)
        || [...this.browsers?.entries.values() ?? []].some(b => b.info.tabs.some(t => t.saved))))
      throw new Error('SSH destination changed. Close saved tabs before reconnecting.');
    Object.assign(this.info, { host: spec.host!, username: spec.user, port: spec.port, status: 'connecting', exitCode: undefined, failure: undefined, lost: undefined });
    this.sshFailure(undefined, this.info.id, this.info.label);
    this.filesOnly = filesOnly && !this.terminals.size && !this.vncs.size && !this.browsers?.entries.size;
    const initial = initialTerminal ? this.openInitialTerminal() : undefined;
    let diagnosticTerminal = initial;
    const transport = this.transport = new SshConnection({ ...spec, host: sshHost(spec.host!) }, this.info.id, this.info.profileId, this.challenges,
      () => {
        diagnosticTerminal = undefined;
        this.remoteFiles = new Files(transport);
        this.info.fileSession = randomUUID();
        this.info.status = 'connected'; this.integration.sync(!this.filesOnly && this.spec.remote_sessions!); this.browsers?.sync();
        // An explicit launch uses the definition selected in Connect, including any edits since the previous attempt.
        const resume = (tab: TerminalController | VncController) => tab.reconnectOnConnect && !(tab.info.saved && this.pendingTabs.has(tab.info.saved.id));
        for (const terminal of this.terminals.values()) if (resume(terminal)) this.startTerminal(terminal);
        for (const vnc of this.vncs.values()) if (resume(vnc)) vnc.start(transport);
        for (const browser of this.browsers?.entries.values() ?? []) { const event = browser.info.application?.event; if (event?.type === 'applications.ended' && event.reason !== 'cancelled') browser.application?.retry(true); }
        for (const launch of this.pendingTabs.values()) launch();
        this.pendingTabs.clear();
        if (!this.filesOnly) void this.detect(transport);
        this.changed();
      },
      (exitCode, failure) => {
        if (exitCode === undefined) return;
        const connecting = this.info.status === 'connecting';
        Object.assign(this.info, { status: 'closed', exitCode, failure: failure?.summary, lost: !connecting });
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
    try { await transport.start(!!this.browsers); }
    catch (error) { this.info.status = 'closed'; initial?.close(); this.disconnected(); this.failVncReconnects(String(error)); this.changed(); throw error; }
    this.changed();
  }
  openInitialTerminal() {
    if (this.hasTabs) return;
    const terminal = this.allocateTerminal();
    this.launchTerminal(terminal);
    return terminal;
  }
  private launchTerminal(terminal: TerminalController) {
    if (this.info.status === 'connected') this.startTerminal(terminal);
    else {
      terminal.reconnectOnConnect = true;
      this.changed();
    }
  }
  enableIntegration() {
    if (this.filesOnly) {
      this.filesOnly = false;
      this.integration.sync(this.spec.remote_sessions!);
      if (this.transport?.connected) void this.detect(this.transport);
    }
  }
  private allocateTerminal(remoteSession?: TerminalSession['remoteSession']) {
    this.enableIntegration();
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
  receiveHelperMessage(message: HelperMessage) {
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
    }
    this.publishRemoteSessions();
    this.changed();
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
    await remoteCommand(this.transport!, session.commands.stop);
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
    this.enableIntegration();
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
    this.launchTerminal(terminal);
    if (this.info.status === 'closed') {
      try { await this.connect(false); }
      catch (error) { if (terminal.reconnectOnConnect) terminal.failure(String(error)); this.changed(); }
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
    if (this.spec.host) return destination(this.spec);
  }
  details(): Promise<ConnectionInfo> {
    return this.transport?.details() ?? Promise.resolve({ status: this.info.status, username: this.info.username || userInfo().username });
  }
  private disconnected() {
    this.pendingTabs.clear();
    this.info.fileSession = undefined;
    this.remoteFiles = undefined;
    this.info.installed = undefined;
    this.integration.sync(false);
    for (const application of this.applications.values()) application.fail('Connection disconnected');
    this.syncHelper();
    for (const terminal of this.terminals.values()) terminal.stop(true);
    for (const vnc of this.vncs.values()) vnc.stop(true);
    this.browsers?.sync();
  }
  async disconnect() {
    Object.assign(this.info, { status: 'closed', exitCode: undefined, failure: undefined, lost: undefined });
    this.sshFailure(undefined, this.info.id, this.info.label);
    const files = this.remoteFiles;
    this.disconnected(); this.changed();
    await this.transport?.stop(files?.release());
  }
  async dispose() {
    this.disposed = true;
    this.configuration.off('changed', this.reload);
    await this.disconnect();
    await this.browsers?.closeConnection();
    for (const terminal of this.terminals.values()) terminal.close();
    for (const vnc of this.vncs.values()) vnc.close();
  }
}
