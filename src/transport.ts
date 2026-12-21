import { ZodError } from 'zod';
import type { API, Event } from './shared';

export type Request = { id: number; method: string; args: unknown[] };
export type Response = { id: number; result?: unknown; error?: string; fields?: Record<string, string> };
export type Message = Response | { event: Event };
export const maxRequestBytes = 2 * 1024 * 1024;
// JSON can use six bytes per UTF-16 code unit. Reserve space for the envelope and two 36-unit strings.
export const maxTerminalInputChunk = Math.floor((maxRequestBytes - 512) / 6);
export interface Transport {
  request(request: Request): Promise<Response>;
  captureRequest?(): Transport['request'];
  onEvent(callback: (event: Event) => void): () => void;
  readVnc?: API['readVnc'];
  writeVnc?: API['writeVnc'];
}
/** Both transports validate the envelope here; each operation validates its arguments in the backend. */
export async function dispatch(input: unknown, invoke: (method: string, args: unknown[]) => unknown): Promise<Response> {
  const request = input as Request | null;
  if (!request || !Number.isSafeInteger(request.id) || typeof request.method !== 'string' || request.method.length > 64 || !Array.isArray(request.args) || request.args.length > 8) throw new Error('Invalid request');
  try { return { id: request.id, result: await invoke(request.method, request.args) }; }
  catch (error) {
    if (error instanceof ZodError) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues)
        fields[issue.path.filter(part => typeof part === 'string').join('.')] ??= issue.message;
      const message = Object.entries(fields).map(([path, text]) => path ? `${path}: ${text}` : text).join('\n');
      return { id: request.id, error: message, fields };
    }
    return { id: request.id, error: error instanceof Error ? error.message : String(error) };
  }
}
