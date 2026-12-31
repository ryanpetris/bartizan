import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';

export type ChannelOptions = { command?: string; pty?: { cols: number; rows: number }; tcp?: { host: string; port: number } };
export class SshChannel extends EventEmitter {
  readonly id = randomUUID();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private written?: (error?: Error | null) => void;
  readonly stdin = new Writable({
    write: (data, _, done) => {
      this.written = done;
      this.send({ op: 'input', id: this.id, data: data.toString('base64') });
    },
    final: done => { this.send({ op: 'eof', id: this.id }); done(); },
  });
  constructor(private send: (message: object) => void) { super(); }
  resize(cols: number, rows: number) { this.send({ op: 'resize', id: this.id, cols, rows }); }
  receive(message: { event: string; stderr?: boolean; data?: string; code?: number; error?: string }) {
    switch (message.event) {
      case 'eof': this.stdin.end(); break;
      case 'open': this.emit('open'); break;
      case 'written': {
        const done = this.written;
        this.written = undefined;
        done?.();
        break;
      }
      case 'data': {
        const stream = message.stderr ? this.stderr : this.stdout;
        const ack = () => this.send({ op: 'ack', id: this.id });
        if (stream.write(Buffer.from(message.data!, 'base64'))) ack();
        else stream.once('drain', ack);
        break;
      }
      case 'exit': this.finish(message.code ?? 1, message.error); break;
    }
  }
  finish(code: number, error?: string) {
    if (this.stdout.writableEnded) return;
    this.stdout.end();
    this.stderr.end();
    this.stdin.destroy();
    this.written?.(new Error(error || 'SSH channel closed'));
    this.emit('close', code, error);
  }
  close() {
    this.send({ op: 'close', id: this.id });
    this.finish(1);
  }
}
