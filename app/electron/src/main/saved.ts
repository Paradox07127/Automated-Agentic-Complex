// JSON object files the shell reads on every use (config.json, state.json), parsed again only when the file changed.
import { readFileSync, statSync } from 'node:fs';
import { asObject } from '../common/json.ts';

const cache = new Map<string, { mtimeMs: number; size: number; value: Record<string, unknown> | null }>();

/** A JSON object file as read; null when it is missing, unreadable or not a JSON object. */
export function readSaved(path: string): Record<string, unknown> | null {
  try {
    const st = statSync(path);
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = asObject(JSON.parse(readFileSync(path, 'utf8')));
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch (e) {
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code !== undefined) return null;
    throw e;
  }
}

/** A JSON object file as read; `{}` when it is missing, unreadable or not a JSON object. */
export const readObject = (path: string): Record<string, unknown> => readSaved(path) ?? {};
