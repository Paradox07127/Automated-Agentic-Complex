// In-memory cache for JSON object files (config.json, state.json), invalidated on writes and when stat metadata changes.
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { isObject } from '../common/json.ts';
import { writeAtomic } from './files.ts';

/** BigInt: a Windows file id passes 2^53. */
interface Stamp {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

type CacheEntry =
  | { ok: true; stamp: Stamp; value: Record<string, unknown> }
  | { ok: false; stamp: Stamp; error: unknown };

const sameStamp = (a: Stamp, b: Stamp): boolean => a.mtimeNs === b.mtimeNs && a.size === b.size && a.ino === b.ino;

const sortedKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (typeof v !== 'object' || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys((v as Record<string, unknown>)[k])]));
};

/** `v` frozen at every level: `peek` hands out the cached object itself. */
const frozen = (v: unknown): unknown => {
  if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) frozen(x);
  return Object.freeze(v);
};

/** config.json's text: keys sorted at every level, two-space indent, no final newline. */
export function configText(object: Record<string, unknown>): string {
  return JSON.stringify(sortedKeys(object), null, 2);
}

export class ConfigStore {
  private readonly cache = new Map<string, CacheEntry>();
  /** What each file last held while it could be read, but no `share_*`: a consent that cannot be read is none. */
  private readonly good = new Map<string, Readonly<Record<string, unknown>>>();

  /** Reads `path` as a JSON object; `{}` when missing; throws when the file exists but is unreadable or not a JSON object.
   *  Returns a fresh clone so callers can mutate the result before writing without affecting the cache. */
  readStrict(path: string): Record<string, unknown> {
    const entry = this.load(path);
    if (entry === null) return {};
    if (!entry.ok) throw entry.error;
    return structuredClone(entry.value);
  }

  /** Reads `path` as a JSON object, a fresh clone; while it is missing, unreadable or not a JSON object, what it last held, else null. */
  read(path: string): Record<string, unknown> | null {
    return structuredClone(this.peek(path)) as Record<string, unknown> | null;
  }

  /** `read` without the copy, for a caller that only looks: the cached object itself, frozen. The file is still checked
   *  each time, so an edit by hand shows at once. */
  peek(path: string): Readonly<Record<string, unknown>> | null {
    try {
      const entry = this.load(path);
      if (entry?.ok) return entry.value;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === undefined) throw e;
    }
    return this.good.get(path) ?? null;
  }

  /** Reads `path` as readStrict does (throwing, with nothing written, when it is unreadable), hands that copy to `change`,
   *  and atomically writes what it returns (owner-only); a null leaves the file as it is. This process is the file's only
   *  writer, and nothing here waits, so no change comes in between. `change` must not touch `path` itself. */
  update(path: string, change: (current: Record<string, unknown>) => Record<string, unknown> | null): void {
    const object = change(this.readStrict(path));
    if (object === null) return;
    this.cache.delete(path);
    writeAtomic(path, configText(object), 0o600);
  }

  private load(path: string): CacheEntry | null {
    let stamp: Stamp, text: string;
    try {
      stamp = statSync(path, { bigint: true });
      const hit = this.cache.get(path);
      if (hit !== undefined && sameStamp(hit.stamp, stamp)) return hit;
      text = readFileSync(path, 'utf8');
    } catch (e) {
      this.cache.delete(path);
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    let entry: CacheEntry;
    try {
      const value: unknown = JSON.parse(text);
      if (!isObject(value)) throw new Error(`${basename(path)} is not an object`);
      entry = { ok: true, stamp, value: frozen(value) as Record<string, unknown> };
    } catch (error) {
      entry = { ok: false, stamp, error };
    }
    this.cache.set(path, entry);
    if (entry.ok) this.good.set(path, Object.fromEntries(Object.entries(entry.value).filter(([key]) => !key.startsWith('share_'))));
    return entry;
  }
}

export const configStore = new ConfigStore();
