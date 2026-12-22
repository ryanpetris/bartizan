import { spawn, execFile, type ChildProcess, type ExecFileException } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { hostKeyMismatch } from '../shared';
import { keyMaterial, plainKeyTypes } from '../core/host-keys';
import type { Spec } from '../core/config';
import { masterArgs, usesHostKeyHelper } from '../core/ssh';
import { unusedPort } from '../core/relay';
import { connectionInfo, type ConnectionInfo } from './connection-info';
import type { Askpass } from './askpass';

function transportFailure(stderr: string, code: number, established: boolean) {
  const lines = stripVTControlCharacters(stderr).trim().split(/\r?\n/).filter(line => line && !/^channel \d+: open failed:/.test(line)).slice(-4);
  // Connection state and pre-authentication logs omit addresses, paths, and server banners.
  const reason = /\b(?:Connection (?:refused|reset|closed|timed out)|Broken pipe|Host key verification failed|Permission denied|Could not resolve hostname|Network is unreachable|No route to host|Address already in use)\b/i;
  const preAuthReason = established ? undefined : lines.map(line =>
    (line === hostKeyMismatch ? hostKeyMismatch : undefined)
    ?? line.match(/^Unable to negotiate with .+?: (no matching (?:host key type|key exchange method|cipher) found)\. Their offer: /)?.[1]
    ?? (line.startsWith('Unable to negotiate with ') ? 'SSH negotiation failed' : undefined)
    ?? line.match(/^Received disconnect from .+ port \d+:\d+: (Too many authentication failures)\.?$/)?.[1]
    ?? line.match(/^(Bad owner or permissions) on /)?.[1]
    ?? line.match(/^Load key ".+": (bad permissions)$/)?.[1]
    ?? line.match(/^(?:ssh: connect to host .+ port \d+|kex_exchange_identification: read): (Operation timed out)$/)?.[1]
  ).filter(Boolean).at(-1);
  const summary = preAuthReason ?? lines.map(line => line.match(reason)?.[0]).filter(Boolean).at(-1) ?? `SSH connection exited with code ${code}`;
  return { summary, diagnostic: established && lines.length ? lines.join('\n') : summary };
}

/** One SSH transport attempt. A connection controller may replace it on reconnect. */
export class SshConnection {
  port = 0;
  socket = '';
  connected = false;
  exitCode?: number;
  private child?: ChildProcess;
  private stopping = false;
  private probe?: ReturnType<typeof setInterval>;
  private cleanup = () => {};
  private finish!: () => void;
  readonly ended = new Promise<void>(resolve => { this.finish = resolve; });
  private observed: Partial<ConnectionInfo> = {};
  private pending?: Promise<ConnectionInfo>;
  constructor(readonly spec: Spec, private id: string, private profileId: string | undefined, private askpass: Askpass, private askpassHelper: string,
    private ready: () => void, private closed: (code?: number, failure?: ReturnType<typeof transportFailure>) => void, private diagnostic: (text: string) => void) {}
  async start() {
    try {
      const temporary = mkdtempSync(join(tmpdir(), 'bartizan-ssh-'));
      this.socket = join(temporary, 'mux');
      this.cleanup = () => { clearInterval(this.probe); this.askpass.unregister(this.id); rmSync(temporary, { recursive: true, force: true }); };
      const pins = this.spec.host_keys?.public_keys?.map(keyMaterial) ?? [];
      const helper = usesHostKeyHelper(this.spec) ? join(temporary, 'host-key') : undefined;
      if (helper) writeFileSync(helper, '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "$BARTIZAN_EXEC" "$BARTIZAN_HOST_KEY_JS" "$@"\n', { mode: 0o700 });
      this.port = await unusedPort();
      const pinData = helper ? JSON.stringify({ pins, types: await plainKeyTypes() }) : undefined;
      const environment = this.askpass.register(this.id, this.spec, process.execPath, this.askpassHelper, this.profileId);
      const child = this.child = spawn('ssh', [...masterArgs(this.spec, this.port, this.socket, helper)], {
        env: { ...process.env, ...environment, BARTIZAN_HOST_KEY_JS: join(dirname(this.askpassHelper), 'host-key.cjs'), BARTIZAN_HOST_KEY_PINS: pinData, LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '', exited: number | undefined;
      let established = false;
      // Refused browser connections are routine, so they stay out of the failure message.
      const diagnostic = (text: string) => {
        if (!established) this.diagnostic(text);
        stderr = (stderr + text).replace(/^channel \d+: open failed:.*\n/gm, '');
        if (stderr.length <= 4096) return;
        const cut = stderr.indexOf('\n', stderr.length - 4096);
        stderr = cut < 0 ? stderr.slice(-4096) : stderr.slice(cut + 1);
      };
      const exit = (code: number) => {
        if (exited !== undefined) return;
        exited = code;
        this.connected = false; this.child = undefined;
        // An askpass helper can hold stderr open until its challenge is withdrawn.
        this.cleanup();
      };
      child.stderr?.setEncoding('utf8'); child.stderr?.on('data', diagnostic);
      child.once('error', error => { diagnostic(`${error.message}\r\n`); exit(255); });
      child.once('exit', code => exit(code ?? 255));
      child.once('close', () => {
        this.exitCode = this.stopping ? undefined : exited ?? 255;
        this.closed(this.exitCode, this.exitCode === undefined ? undefined : transportFailure(stderr, this.exitCode, established));
        this.finish();
      });
      let probing = false;
      this.probe = setInterval(() => {
        if (probing || exited !== undefined || this.stopping || !existsSync(this.socket)) return;
        probing = true;
        this.check(error => {
          probing = false;
          if (error || exited !== undefined || this.stopping) return;
          established = this.connected = true; stderr = ''; clearInterval(this.probe); this.ready();
        });
      }, 100);
    } catch (error) { this.cleanup(); this.finish(); throw error; }
  }
  async stop() {
    this.stopping = true; this.connected = false; this.exitCode = undefined; clearInterval(this.probe);
    const child = this.child;
    if (!child) return this.ended;
    child.kill();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 1000);
    try { await this.ended; } finally { clearTimeout(deadline); }
  }
  check(callback: (error: ExecFileException | null) => void) {
    return execFile('ssh', ['-F', 'none', '-S', this.socket, '-O', 'check', '--', this.spec.host!], { timeout: 1000, env: { ...process.env, LC_ALL: 'C' } }, callback);
  }
  details(): Promise<ConnectionInfo> {
    if (this.pending) return this.pending;
    const read = async (): Promise<ConnectionInfo> => {
      const metrics = this.connected ? await connectionInfo(this.socket, this.spec.host!) : {};
      const { duration, received, sent, ...negotiated } = metrics;
      Object.assign(this.observed, negotiated);
      return { ...this.observed, ...(this.connected ? metrics : {}), status: this.connected ? 'connected' : this.exitCode === undefined && !this.stopping ? 'connecting' : 'closed', exitCode: this.exitCode, username: this.spec.username || userInfo().username };
    };
    return this.pending = read().finally(() => { this.pending = undefined; });
  }
}
