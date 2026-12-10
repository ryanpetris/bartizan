import { execFileSync } from 'node:child_process';

export const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/;

const fingerprints = new Map<string, string>();

/** Validates one plain OpenSSH public key; comments do not participate in trust. */
export function publicKeyFingerprint(value: string): string {
  if (value.length > 65536 || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new Error('Expected a single OpenSSH public host key');
  const match = /^[ \t]*(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n]*)?$/.exec(value);
  if (!match) throw new Error('Expected an Ed25519, ECDSA or RSA public host key');
  const material = `${match[1]} ${match[2]}`;
  let fingerprint = fingerprints.get(material);
  if (fingerprint === undefined) {
    let output: string;
    try {
      output = execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', '-'], { input: `${material}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { throw new Error('Invalid public host key'); }
    fingerprint = /^\d+ (SHA256:\S+) [^\r\n]+\n?$/.exec(output)?.[1];
    if (!fingerprint || !fingerprintPattern.test(fingerprint)) throw new Error('Invalid public host key');
    fingerprints.set(material, fingerprint);
  }
  return fingerprint;
}

export function hostKeyPins(keys?: { fingerprints?: string[]; public_keys?: string[] }): string[] {
  return [...new Set([...(keys?.fingerprints ?? []), ...(keys?.public_keys ?? []).map(publicKeyFingerprint)])];
}

export function pinnedHostKey(pins: unknown, args: string[]): string {
  if (!Array.isArray(pins) || !pins.length || pins.some(pin => typeof pin !== 'string' || !fingerprintPattern.test(pin))) throw new Error('Invalid host key fingerprints');
  const [reason, type, encoded, fingerprint] = args;
  if (reason === 'ORDER') return '';
  if (args.length !== 4 || !['HOSTNAME', 'ADDRESS'].includes(reason!)) throw new Error('Invalid host key lookup');
  if (!type || !/^[A-Za-z0-9@._+-]+$/.test(type) || type.includes('-cert-')) throw new Error('Pinned connections require a public host key, not a host certificate');
  if (!encoded || encoded.length > 65536 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid host key');
  if (!fingerprint || !fingerprintPattern.test(fingerprint)) throw new Error('Invalid host key fingerprint');
  if (!pins.includes(fingerprint)) throw new Error(`Host key fingerprint does not match configured pins: ${fingerprint}`);
  return `* ${type} ${encoded}\n`;
}
