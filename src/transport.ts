import { ZodError } from 'zod';
import type { API, Event } from './shared';

export type Request = { id: number; method: string; args: unknown[] };
export type Response = { id: number; result?: unknown; error?: string; fields?: Record<string, string> };
export type Message = Response | { event: Event };
export interface Transport {
  request(request: Request): Promise<Response>;
  onEvent(callback: (event: Event) => void): () => void;
  readVnc?: API['readVnc'];
  writeVnc?: API['writeVnc'];
}
/** Electron validates the request envelope before dispatching the operation. */
export async function dispatch(input: unknown, invoke: (method: string, args: unknown[]) => unknown): Promise<Response> {
  const request = input as Request | null;
  if (!request || !Number.isSafeInteger(request.id) || typeof request.method !== 'string' || !Array.isArray(request.args)) throw new Error('Invalid request');
  try { return { id: request.id, result: await invoke(request.method, request.args) }; }
  catch (error) {
    if (error instanceof ZodError) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues)
        fields[issue.path.filter(part => typeof part === 'string').join('.')] ??= issue.message;
      const message = Object.entries(fields).map(([path, text]) => path ? `${path}: ${text}` : text).join('\n');
      return { id: request.id, error: message, fields };
    }
    if (error instanceof Error && 'fields' in error) return { id: request.id, error: error.message, fields: error.fields as Response['fields'] };
    return { id: request.id, error: error instanceof Error ? error.message : String(error) };
  }
}
