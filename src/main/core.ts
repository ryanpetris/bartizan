import { spawn } from 'node:child_process';
import type { Capabilities, Event } from '../shared';
import type { Response } from '../transport';
import type { SavedPage } from './browser';
import type { ApplicationUpdate } from './application-session';
import { coreBinary } from './serve';

export type CoreEvent = Event
  | SavedPage | ApplicationUpdate
  | { type: 'publish-progress'; id: string; bytes: number };

type Header = (Response | { event: CoreEvent }) & { binary?: number };

export class Core {
  private readonly child = spawn(coreBinary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  private readonly closed: Promise<void>;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private nextId = 0;
  private stopped?: Error;
  private ready = false;

  static async start(config: string, capabilities: Capabilities, onEvent: (event: CoreEvent) => void): Promise<Core> {
    const core = new Core(onEvent);
    try {
      await core.request('start', [config, capabilities]);
      core.ready = true;
      return core;
    } catch (error) {
      await core.close();
      throw error;
    }
  }

  private constructor(private onEvent: (event: CoreEvent) => void) {
    const { child } = this;
    this.closed = new Promise(resolve => child.once('close', () => {
      this.stop(new Error('Backend is closed'));
      resolve();
    }));
    child.once('error', error => this.stop(error));
    child.stdin.once('error', error => this.stop(error));
    child.stdout.once('error', error => this.stop(error));

    let size: number | undefined;
    let header: Header | undefined;
    child.stdout.on('readable', () => {
      for (;;) {
        if (size === undefined) {
          const prefix = child.stdout.read(4);
          if (prefix?.length !== 4) return;
          size = prefix.readUInt32BE();
        }
        if (!header) {
          const json = child.stdout.read(size);
          if (json?.length !== size) return;
          header = JSON.parse(json.toString()) as Header;
        }
        let bytes: Buffer | undefined;
        if (header.binary !== undefined) {
          const body = header.binary ? child.stdout.read(header.binary) : Buffer.alloc(0);
          if (body?.length !== header.binary) return;
          bytes = body;
        }
        this.receive(header, bytes);
        size = header = undefined;
      }
    });
  }

  private receive(header: Header, bytes?: Buffer) {
    if ('event' in header) {
      const { event } = header;
      if (event.type === 'data') event.data = bytes!.toString();
      this.onEvent(event);
      return;
    }
    const { id, result, error, fields } = header;
    const pending = this.pending.get(id);
    this.pending.delete(id);
    if (error !== undefined) pending?.reject(fields ? Object.assign(new Error(error), { fields }) : new Error(error));
    else if (bytes && result) pending?.resolve({ ...result, data: bytes });
    else pending?.resolve(bytes ?? result);
  }

  async request(method: string, args: unknown[] = [], binary?: Uint8Array): Promise<any> {
    if (this.stopped) throw this.stopped;
    if (method === 'input' && typeof args[1] === 'string') {
      binary = Buffer.from(args[1]);
      args = [...args];
      args[1] = null;
    }
    if (method === 'file') {
      const file = args[1] as { action: string; data?: Uint8Array };
      if (file?.action === 'write' && file.data instanceof Uint8Array) {
        binary = file.data;
        args = [...args];
        args[1] = { ...file, data: undefined };
      }
    }
    const id = ++this.nextId;
    const header = Buffer.from(JSON.stringify({ id, method, args, binary: binary?.byteLength }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(header.length);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(Buffer.concat(binary ? [prefix, header, binary] : [prefix, header]));
    });
  }

  snapshot(): Promise<Event[]> { return this.request('snapshot'); }

  private stop(error: Error) {
    if (this.stopped) return;
    this.stopped = error;
    this.child.stdin.end();
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    if (this.ready) this.onEvent({ type: 'transport', error: error.message });
  }

  close(): Promise<void> {
    this.ready = false;
    this.stop(new Error('Backend is closed'));
    return this.closed;
  }
}
