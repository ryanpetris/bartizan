import type { SshChannel } from './ssh-channel';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sshHost } from '../core/ssh';
import { portSchema, specSchema, readSecret, type Secret } from '../core/config';
import { vncLimits, type VncDestination, type VncSession } from '../shared';
import { sessionError } from './remote-sessions';
import type { ConnectionController } from './connection';
import type { SshConnection } from './ssh-connection';

export const vncDestinationSchema = z.strictObject({
  host: specSchema.shape.host.unwrap().default('localhost'),
  port: portSchema.default(5900),
});

/** One tab and its current pipe-based SSH channel. Each read supplies at most one IPC payload. */
export class VncController {
  readonly info: VncSession;
  reconnectOnConnect = false;
  private child?: SshChannel;
  private reading?: (data: Uint8Array | null) => void;
  private pull?: () => void;
  private cleanup?: () => void;
  private exited = false;
  private firstRead = true;
  credentials?: { username?: string; password?: Secret };
  constructor(readonly connection: ConnectionController, destination: VncDestination) {
    this.info = { ...destination, id: randomUUID(), connectionId: connection.info.id, attempt: randomUUID(), status: 'connecting' };
  }
  start(transport: SshConnection) {
    this.stop();
    this.exited = false;
    this.firstRead = true;
    Object.assign(this.info, { attempt: randomUUID(), status: 'connecting', error: undefined, exitCode: undefined });
    try {
      const child = this.child = transport.open({ tcp: { host: sshHost(this.info.host), port: this.info.port } });
      let stderr = '', result: { code: number } | undefined;
      const failPipe = (error: Error) => { if (this.child === child) this.failure(error.message); };
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (text: string) => { stderr = (stderr + text).slice(-4096); });
      child.stdin.on('error', failPipe);
      child.stdout.on('error', failPipe);
      child.stderr.on('error', failPipe);
      child.once('open', () => {
        if (this.child !== child) return;
        this.info.status = 'connected'; this.connection.changed();
      });
      const pull = this.pull = () => {
        const resolve = this.reading;
        if (!resolve) return;
        const data: Buffer | null = child.stdout.read(Math.min(child.stdout.readableLength, vncLimits.chunk) || 1);
        if (data) {
          this.reading = undefined; resolve(Uint8Array.from(data));
        } else if (result && (child.stdout.readableEnded || child.stdout.destroyed)) {
          this.child = undefined; this.reading = undefined; this.pull = undefined;
          this.cleanup?.(); this.cleanup = undefined;
          this.info.status = 'closed'; this.info.exitCode = result.code;
          if (result.code !== 0) this.info.error = this.diagnostic(stderr) || `VNC channel exited with code ${result.code}`;
          this.connection.changed(); resolve(null);
        }
      };
      child.stdout.on('readable', pull); child.stdout.on('end', pull);
      this.cleanup = () => { child.stdout.off('readable', pull); child.stdout.off('end', pull); };
      child.once('close', (code, error) => {
        if (this.child !== child) return;
        this.exited = true;
        this.reconnectOnConnect = !transport.connected;
        stderr ||= error || '';
        result = { code };
        pull();
      });
    } catch (error) { this.failure(String(error)); }
    this.connection.changed();
  }
  private diagnostic(text: string) { return sessionError(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim(); }
  failure(message: string) {
    this.stop(); this.info.error = this.diagnostic(message); this.info.exitCode = undefined; this.connection.changed();
  }
  private current(attempt: string) {
    if (attempt !== this.info.attempt) throw new Error('VNC attempt is no longer current');
    return this.child;
  }
  /** Only the viewer of this attempt receives credentials, with its first bytes. */
  async readViewer(attempt: string) {
    const data = await this.read(attempt);
    if (!data || !this.firstRead || !this.credentials || attempt !== this.info.attempt) return data;
    this.firstRead = false;
    try {
      const { username, password } = this.credentials;
      return { data, credentials: { username, password: readSecret(password) } };
    } catch {
      this.failure('Could not read VNC password');
      return null;
    }
  }
  read(attempt: string): Promise<Uint8Array | null> {
    const child = this.current(attempt);
    if (!child) return Promise.resolve(null);
    if (this.reading) throw new Error('A VNC read is already pending');
    return new Promise(resolve => {
      this.reading = resolve; this.pull!();
    });
  }
  async write(attempt: string, data: Uint8Array) {
    const child = this.current(attempt);
    if (!child || this.exited || child.stdin.destroyed) throw new Error('VNC channel is closed');
    if (!(data instanceof Uint8Array) || data.byteLength > vncLimits.chunk) {
      this.failure('VNC input limit exceeded'); throw new Error('VNC input limit exceeded');
    }
    if (!data.byteLength) return;
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(Buffer.from(data), error => { if (error) reject(error); else resolve(); });
    });
  }
  stop(interrupted = false) {
    if (!interrupted) this.reconnectOnConnect = false;
    else if (this.child && !this.exited) this.reconnectOnConnect = true;
    const child = this.child; this.child = undefined;
    this.reading?.(null); this.reading = undefined; this.pull = undefined;
    this.cleanup?.(); this.cleanup = undefined;
    this.info.status = 'closed';
    child?.stdin.destroy(); child?.stdout.destroy(); child?.stderr.destroy(); child?.close();
  }
  close() { this.stop(); this.connection.vncs.delete(this.info.id); this.connection.changed(); }
}
