import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { randomUUID } from 'node:crypto';
import { keyMaterial } from '../core/host-keys';
import { hostKeyMismatch } from '../shared';
import { coreBinary } from '../core/ssh';
import type { Spec } from '../core/config';
import type { ConnectionInfo } from './connection-info';
import type { Challenges } from './challenges';
import { SshChannel, type ChannelOptions } from './ssh-channel';

export class SshConnection {
  port = 0;
  connected = false;
  exitCode?: number;
  private child?: ChildProcessWithoutNullStreams;
  private stopping = false;
  private finish!: () => void;
  readonly ended = new Promise<void>(resolve => { this.finish = resolve; });
  get closing() { return this.stopping && this.child ? this.ended : undefined; }
  private observed: Partial<ConnectionInfo> = {};
  private channels = new Map<string, SshChannel>();
  private files = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private started?: number;
  constructor(readonly spec: Spec, private id: string, private profileId: string | undefined, private challenges: Challenges,
    private ready: () => void, private closed: (code?: number, failure?: { summary: string; diagnostic: string }) => void, private diagnostic: (text: string) => void) {}
  private send = (message: object) => { this.child?.stdin.write(JSON.stringify(message) + '\n'); };
  open(options: ChannelOptions) {
    if (!this.connected) throw new Error('SSH connection closed');
    const channel = new SshChannel(this.send);
    this.channels.set(channel.id, channel);
    channel.once('close', () => this.channels.delete(channel.id));
    this.send({ op: 'open', id: channel.id, ...options });
    return channel;
  }
  file(request: object) {
    if (!this.connected) throw new Error('SSH connection closed');
    return new Promise<unknown>((resolve, reject) => {
      const id = randomUUID();
      this.files.set(id, { resolve, reject });
      this.send({ ...request, op: 'file', id });
    });
  }
  start(proxy: boolean) {
    const { host, port, user, auth, trust, ssh } = this.spec;
    const child = this.child = spawn(coreBinary);
    let failure = 'SSH connection closed';
    child.stdin.on('error', () => child.kill());
    child.stderr.resume();
    child.once('error', () => { failure = 'Could not launch SSH backend'; });
    this.send({ host, has_password: !!auth?.password && auth.password !== 'prompt', port: port ?? 22, user: user || userInfo().username, method: auth?.method ?? 'auto', keys: auth?.key_files ?? [],
      agent: typeof auth?.agent === 'string' ? auth.agent : auth?.agent === false ? undefined : process.env.SSH_AUTH_SOCK,
      pins: trust?.pinned?.map(keyMaterial) ?? [], trust: trust?.on_unknown ?? 'ask', ...ssh });
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line);
      if (this.stopping && message.event !== 'file') return;
      const { event, id, error, ...fields } = message;
      switch (event) {
        case 'info': Object.assign(this.observed, fields); break;
        case 'prompt':
          void this.challenges.ask(this.id, this.spec, this.profileId, message).then(value => this.send({ op: 'answer', value }));
          break;
        case 'error': failure = error === 'Host key mismatch' ? hostKeyMismatch : error; break;
        case 'ready':
          if (proxy) { this.send({ op: 'proxy' }); break; }
          this.establish();
          break;
        case 'proxy':
          if (error) { failure = error; child.kill(); break; }
          this.port = fields.port;
          this.establish();
          break;
        case 'file': {
          const pending = this.files.get(id);
          this.files.delete(id);
          if (error) pending?.reject(new Error(error));
          else pending?.resolve(fields.value);
          break;
        }
        default: this.channels.get(id)?.receive(message);
      }
    });
    child.once('close', code => {
      this.child = undefined;
      if (!this.connected && !this.stopping) this.diagnostic(failure + '\r\n');
      this.connected = false;
      this.challenges.unregister(this.id);
      this.exitCode = this.stopping ? undefined : code ?? 1;
      this.closed(this.exitCode, this.stopping ? undefined : { summary: failure, diagnostic: failure });
      for (const channel of this.channels.values()) channel.finish(1, failure);
      for (const request of this.files.values()) request.reject(new Error(failure));
      this.files.clear();
      this.finish();
    });
  }
  private establish() { this.connected = true; this.started = Date.now(); this.ready(); }
  async stop(cleanup?: Promise<void>) {
    if (this.stopping) return this.ended;
    this.stopping = true;
    if (cleanup) await cleanup;
    this.child?.kill();
    await this.ended;
  }
  async details(): Promise<ConnectionInfo> {
    return { ...this.observed, status: this.connected ? 'connected' : this.child ? 'connecting' : 'closed', username: this.spec.user || userInfo().username,
      exitCode: this.exitCode, duration: this.connected && this.started ? Math.floor((Date.now() - this.started) / 1000) + 's' : undefined };
  }
}
