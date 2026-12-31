import { randomUUID } from 'node:crypto';
import { CredentialError, readSecret, secretValue, type Spec } from '../core/config';

export type HostKey = { host: string; publicKey: string };
export type Challenge = { id: string; connectionId: string; prompt: string; secret?: 'password' | 'passphrase'; hostKey?: HostKey; echo?: boolean };
export type Prompt = { kind: 'host' | 'text' | 'secret' | 'password' | 'passphrase'; prompt: string };

export class Challenges {
  private used = new Map<string, Set<string>>();
  private pending = new Map<string, { challenge: Challenge; resolve: (value: string | null) => void }>();
  constructor(private notify: (challenge: Challenge) => void, private withdrawn: (id: string) => void, private error: (message: string, connectionId: string) => void,
    private saveHostKey: (profileId: string, spec: Spec, publicKey: string) => Promise<void>) {}
  get challenges() { return [...this.pending.values()].map(entry => entry.challenge); }
  async ask(connectionId: string, spec: Spec, profileId: string | undefined, { kind, prompt }: Prompt) {
    const secret = kind === 'password' || kind === 'passphrase' ? kind : undefined;
    if (secret && !this.used.get(connectionId)?.has(secret)) {
      const used = this.used.get(connectionId) ?? new Set();
      used.add(secret);
      this.used.set(connectionId, used);
      try {
        const value = readSecret(spec.auth?.[secret]);
        if (value !== undefined) return value;
      } catch (error) {
        this.error(error instanceof CredentialError ? error.message : 'Configured credential could not be read', connectionId);
      }
    }
    const hostKey = kind === 'host' ? { host: spec.host!, publicKey: prompt } : undefined;
    const challenge = { id: randomUUID(), connectionId, prompt, secret, hostKey, echo: kind === 'text' };
    const value = hostKey && profileId && spec.trust?.on_unknown === 'accept-new' ? 'yes' : await new Promise<string | null>(resolve => {
      this.pending.set(challenge.id, { challenge, resolve });
      this.notify(challenge);
    });
    if (hostKey && profileId && value === 'yes') {
      try { await this.saveHostKey(profileId, spec, hostKey.publicKey); }
      catch (error) { this.error('Cannot save host key: ' + (error as Error).message, connectionId); return null; }
    }
    return value;
  }
  answer(id: string, input: unknown) {
    const value = secretValue.nullable().parse(input);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.withdrawn(id);
    pending.resolve(value);
    return pending.challenge.connectionId;
  }
  unregister(connectionId: string) {
    this.used.delete(connectionId);
    for (const [id, entry] of this.pending) if (entry.challenge.connectionId === connectionId) this.answer(id, null);
  }
  close() { for (const id of this.pending.keys()) this.answer(id, null); }
}
