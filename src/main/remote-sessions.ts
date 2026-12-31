import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { SshConnection } from './ssh-connection';

export const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const sessionError = (output: string) => stripVTControlCharacters(output).split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-3).join('\n').slice(-1024).replace(/^[\uDC00-\uDFFF]/, '');
export function loginCommand(command: string): string {
  const script = `exec sh -c ${quoteShell(command)}`;
  return `exec sh -c ${quoteShell(`case "\${SHELL##*/}" in csh|tcsh) session_shell_flags=-ic ;; *) session_shell_flags=-ilc ;; esac; exec "$SHELL" "$session_shell_flags" ${quoteShell(script)}`)}`;
}
export function terminalCommand(directory?: string, command?: string) {
  if (!directory) return command;
  const path = directory === '~' ? '"$HOME"' : directory.startsWith('~/') ? '"$HOME"/' + quoteShell(directory.slice(2))
    : quoteShell(directory.startsWith('/') ? directory : './' + directory);
  return `cd ${path} || exit\n${command ?? 'exec "$SHELL" -i'}`;
}
/** Runs a command through the login shell, skipping any output before the command starts. */
export function remoteCommand(transport: SshConnection, command: string): Promise<string> {
  const marker = `bartizan-${randomUUID()}`;
  const framed = loginCommand(`printf '%s\\n' ${quoteShell(marker)}; export LC_ALL=C; ${command}`);
  return new Promise((resolve, reject) => {
    const channel = transport.open({ command: framed });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { reject(new Error('The session command timed out')); channel.close(); }, 8000);
    const collect = (value: string, chunk: string) => {
      if (Buffer.byteLength(value) + Buffer.byteLength(chunk) > 1024 * 1024) {
        reject(new Error('Session output too large')); channel.close(); return value;
      }
      return value + chunk;
    };
    channel.stdout.setEncoding('utf8').on('data', chunk => { stdout = collect(stdout, chunk); });
    channel.stderr.setEncoding('utf8').on('data', chunk => { stderr = collect(stderr, chunk); });
    channel.stdin.end();
    channel.once('close', (code, error) => {
      clearTimeout(timer);
      const output = stdout.replace(/\r\n/g, '\n');
      const start = output.indexOf(marker + '\n');
      const result = start < 0 ? '' : output.slice(start + marker.length + 1);
      if (code) reject(new Error(sessionError(result || stderr || output) || error || 'The session command failed'));
      else if (start < 0) reject(new Error('The session command did not run'));
      else resolve(result);
    });
  });
}
