import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { domainToASCII } from 'node:url';
import type { Spec } from './config';

// Preserve literal addresses and the spelling of ASCII hosts.
export const sshHost = (host: string) => /[^\x00-\x7f]/.test(host) ? domainToASCII(host) : host;

const quoteArgument = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
const quoteOption = (value: string) => quoteArgument(value.replaceAll('%', '%%'));

export function usesHostKeyHelper({ host_keys: keys }: Spec) {
  return Boolean(keys?.pinned?.length) || (keys?.on_unknown !== 'reject' && keys?.on_unknown !== 'ignore');
}

export function sshArgs(spec: Spec, socksPort?: number | '<allocated port>', hostKeyHelper = '<host-key helper>'): string[] {
  const args = ['-F', 'none'];
  const option = (key: string, value: string | number | boolean) => args.push('-o', `${key}=${typeof value === 'boolean' ? (value ? 'yes' : 'no') : value}`);
  const verify = usesHostKeyHelper(spec);
  const unchecked = !verify && spec.host_keys?.on_unknown === 'ignore';
  option('UserKnownHostsFile', unchecked ? '/dev/null' : 'none');
  option('GlobalKnownHostsFile', 'none'); option('UpdateHostKeys', false); option('CheckHostIP', false);
  option('StrictHostKeyChecking', !unchecked);
  if (verify) {
    option('KnownHostsCommand', `${quoteArgument(hostKeyHelper)} %I %t %K`);
    option('VerifyHostKeyDNS', false);
    if (!spec.ssh?.HostKeyAlgorithms) option('HostKeyAlgorithms', '-*-cert*');
  }
  option('PermitLocalCommand', false);
  option('ForwardX11', false); option('EscapeChar', 'none');
  const auth = spec.auth ?? {};
  const method = auth.method ?? 'auto';
  option('PubkeyAuthentication', ['auto', 'agent', 'key'].includes(method));
  option('PasswordAuthentication', ['auto', 'password'].includes(method));
  option('KbdInteractiveAuthentication', ['auto', 'keyboard-interactive'].includes(method));
  option('GSSAPIAuthentication', false); option('HostbasedAuthentication', false);
  // A configured password is tried before keyboard-interactive prompts.
  const preferred = auth.password && auth.password !== 'prompt' ? ['publickey', 'password', 'keyboard-interactive'] : ['publickey', 'keyboard-interactive', 'password'];
  option('PreferredAuthentications', method === 'auto' ? preferred.join(',') : method === 'agent' || method === 'key' ? 'publickey' : method);
  const agent = typeof auth.agent === 'string' ? auth.agent : auth.agent === false ? 'none' : 'SSH_AUTH_SOCK';
  if (method === 'agent') {
    option('IdentityFile', 'none'); option('IdentitiesOnly', false);
    option('IdentityAgent', quoteOption(agent));
  } else {
    option('IdentitiesOnly', Boolean(auth.key_files?.length));
    option('IdentityAgent', method === 'auto' ? quoteOption(agent) : 'none');
    if (method !== 'auto' || auth.key_files?.length) option('IdentityFile', 'none');
    if (auth.key_files?.length) for (const file of auth.key_files) option('IdentityFile', quoteOption(file));
  }
  for (const [key, value] of Object.entries(spec.ssh ?? {})) {
    if (value != null && value !== '') option(key, value);
  }
  if (socksPort !== undefined) { args.push('-D', `127.0.0.1:${socksPort}`); option('ExitOnForwardFailure', true); }
  args.push('-p', String(spec.port ?? 22));
  if (spec.user) args.push('-l', spec.user);
  args.push('--', sshHost(spec.host!));
  return args;
}
export function masterArgs(spec: Spec, socksPort: number | '<allocated port>', socket: string, hostKeyHelper?: string): string[] {
  const args = sshArgs(spec, socksPort, hostKeyHelper);
  return ['-M', '-N', '-S', socket, '-o', 'ControlPersist=no', ...args];
}
type Options = NonNullable<Spec['ssh']>;
const optionChecks = new Map<string, boolean>();
/** Ask the installed client once for a valid group, isolating individual errors only on failure. */
export async function rejectedOptions(options: Options) {
  const keys = (Object.keys(options) as (keyof Options)[]).filter(key =>
    options[key] != null && key !== 'AddressFamily' && typeof options[key] !== 'boolean' && options[key] !== '');
  const rejects = async (group: typeof keys) => {
    const args = group.flatMap(key => ['-o', key + '=' + options[key]]);
    const id = JSON.stringify(args);
    const known = optionChecks.get(id);
    if (known !== undefined) return known;
    const child = spawn('ssh', ['-G', '-F', 'none', ...args, '--', 'example.invalid'], { stdio: 'ignore' });
    const [status] = await once(child, 'close');
    const rejected = status !== 0;
    optionChecks.set(id, rejected);
    return rejected;
  };
  if (!keys.length || !await rejects(keys)) return [];
  if (keys.length === 1) return keys;
  const invalid: typeof keys = [];
  for (const key of keys) if (await rejects([key])) invalid.push(key);
  return invalid;
}
