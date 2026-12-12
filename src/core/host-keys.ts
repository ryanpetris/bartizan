import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;

let plainTypes: Promise<string[]> | undefined;
export function plainKeyTypes() {
  return plainTypes ??= promisify(execFile)('ssh', ['-Q', 'key-plain'])
    .then(({ stdout }) => stdout.trim().split(/\s+/))
    .catch(error => { plainTypes = undefined; throw error; });
}

const fingerprints = new Map<string, Promise<string>>();
let pending = Promise.resolve();

function fingerprint(material: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const invalid = () => reject(new Error('Invalid public host key'));
    const child = execFile('ssh-keygen', ['-l', '-E', 'sha256', '-f', '-'], (error, output) => {
      const hash = /^\d+ (SHA256:\S+) [^\r\n]+\n?$/.exec(output)?.[1];
      if (error || !hash || !fingerprintPattern.test(hash)) invalid();
      else resolve(hash);
    });
    child.stdin!.on('error', invalid);
    child.stdin!.end(`${material}\n`);
  });
}

/** Validates one plain OpenSSH public key; comments do not participate in trust. */
export async function publicKeyFingerprint(value: string): Promise<string> {
  if (value.length > 65536 || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new Error('Expected a single OpenSSH public host key');
  const match = /^[ \t]*(\S+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n]*)?$/.exec(value);
  if (!match || !(await plainKeyTypes()).includes(match[1]!)) throw new Error('Expected a supported plain OpenSSH public key');
  const material = `${match[1]} ${match[2]}`;
  const cached = fingerprints.get(material);
  if (cached) return cached;
  // Zod starts all array refinements together. Run one ssh-keygen at a time.
  const check = pending.then(() => fingerprint(material));
  fingerprints.set(material, check);
  pending = check.then(() => {}, () => { fingerprints.delete(material); });
  return check;
}

export async function hostKeyPins(keys?: { fingerprints?: string[]; public_keys?: string[] }): Promise<string[]> {
  const hashes = await Promise.all((keys?.public_keys ?? []).map(publicKeyFingerprint));
  return [...new Set([...(keys?.fingerprints ?? []), ...hashes])];
}

export function pinnedHostKey(pins: string[], args: string[], types: string[]): string {
  const [reason, type, encoded, fingerprint] = args;
  if (reason === 'ORDER') return '';
  if (args.length !== 4 || !['HOSTNAME', 'ADDRESS'].includes(reason!)) throw new Error('Invalid host key lookup');
  if (!type || !types.includes(type)) throw new Error('Pinned connections require a supported plain public key');
  if (!encoded || encoded.length > 65536 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid host key');
  if (!fingerprint || !fingerprintPattern.test(fingerprint)) throw new Error('Invalid host key fingerprint');
  if (!pins.includes(fingerprint)) throw new Error(`Host key fingerprint does not match configured pins: ${fingerprint}`);
  return `* ${type} ${encoded}\n`;
}
