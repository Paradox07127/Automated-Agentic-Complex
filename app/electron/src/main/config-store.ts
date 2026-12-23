// In-memory cache for JSON object files (config.json, state.json), invalidated on writes and when stat metadata changes.
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { basename } from 'node:path';
import { isObject } from '../common/json.ts';
import { writeAtomic } from './files.ts';

export interface ConfigStoreFs {
  statSync(path: string, options: { bigint: true }): { mtimeNs: bigint; size: bigint; ino: bigint };
  readFileSync(path: string, encoding: 'utf8'): string;
  writeAtomic(path: string, text: string, mode?: number): void;
}

const DEFAULT_FS: ConfigStoreFs = {
  statSync: (path, options) => statSync(path, options),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  writeAtomic,
};

/** BigInt: a Windows file id passes 2^53. */
interface Stamp {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

type CacheEntry =
  | { ok: true; stamp: Stamp; value: Record<string, unknown> }
  | { ok: false; stamp: Stamp; error: Error };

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

/** A holder writes in milliseconds, so a lock this old was left by a process that died; agentd uses the same age. */
export const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 5;
/** A creation refused this long is a real permission error, not a lock being deleted. */
const LOCK_REFUSED_MS = 1000;

const lockAgeMs = (lock: string): number | null => {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch {
    return null;
  }
};

/** Removes the stale `lock` by moving it to `aside` first: of two processes removing it at once, the later one moves the
 *  earlier one's new lock, finds it fresh and puts it back. */
function dropStale(lock: string, aside: string): void {
  try {
    renameSync(lock, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const age = lockAgeMs(aside);
  if (age === null || age <= LOCK_STALE_MS) {
    try {
      linkSync(aside, lock);
    } catch {
      // A lock taken meanwhile stands.
    }
  }
  rmSync(aside, { force: true });
}

/** Takes `<path>.lock`, created exclusively with this hold's id in it, the lock agentd's infra/config_file.py takes; a lock
 *  older than LOCK_STALE_MS is removed first. The release returned deletes the lock only while it still holds that id. */
export function takeLock(path: string): () => void {
  const lock = `${path}.lock`, id = randomUUID();
  let refusedSince: number | null = null;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      try {
        writeSync(fd, id);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        refusedSince = null;
      } else if (code === 'EPERM' || code === 'EACCES') {
        // Windows refuses, for a moment, to create a file whose deletion is still pending.
        refusedSince ??= Date.now();
        if (Date.now() - refusedSince > LOCK_REFUSED_MS) throw e;
      } else {
        throw e;
      }
    }
    const age = lockAgeMs(lock);
    if (age !== null && age > LOCK_STALE_MS) {
      dropStale(lock, `${lock}.${id}`);
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
  return () => {
    if (readFileSync(lock, 'utf8') === id) rmSync(lock, { force: true });
  };
}

/** Runs `fn` holding `<path>.lock` (`takeLock`). */
function withLock(path: string, fn: () => void): void {
  const release = takeLock(path);
  try {
    fn();
  } finally {
    try {
      release();
    } catch {
      // fn's result stands: the next writer removes the lock once it is stale.
    }
  }
}

/** config.json's text: keys sorted at every level, two-space indent, no final newline. */
export function configText(object: Record<string, unknown>): string {
  return JSON.stringify(sortedKeys(object), null, 2);
}

export class ConfigStore {
  private readonly fs: ConfigStoreFs;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(fs: ConfigStoreFs = DEFAULT_FS) {
    this.fs = fs;
  }

  /** Reads `path` as a JSON object; `{}` when missing; throws when the file exists but is unreadable or not a JSON object.
   *  Returns a fresh clone so callers can mutate the result before writing without affecting the cache. */
  readStrict(path: string): Record<string, unknown> {
    const entry = this.load(path);
    if (entry === null) return {};
    if (!entry.ok) throw entry.error;
    return structuredClone(entry.value);
  }

  /** Reads `path` as a JSON object, a fresh clone; null when missing, unreadable or not a JSON object. */
  read(path: string): Record<string, unknown> | null {
    try {
      const entry = this.load(path);
      return entry !== null && entry.ok ? structuredClone(entry.value) : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== undefined) return null;
      throw e;
    }
  }

  /** `read` without the copy, for a caller that only looks: the cached object itself, frozen. The file is still checked
   *  each time, so an edit by hand or by agentd shows at once. */
  peek(path: string): Readonly<Record<string, unknown>> | null {
    try {
      const entry = this.load(path);
      return entry !== null && entry.ok ? entry.value : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== undefined) return null;
      throw e;
    }
  }

  /** Under `<path>.lock`: reads `path` as readStrict does (throwing, with nothing written, when it is unreadable), hands
   *  that copy to `change`, and atomically writes what it returns (owner-only), refreshing the cached entry; a null
   *  leaves the file as it is. `change` must not touch `path` itself. */
  update(path: string, change: (current: Record<string, unknown>) => Record<string, unknown> | null): void {
    withLock(path, () => {
      const object = change(this.readStrict(path));
      if (object === null) return;
      const text = configText(object);
      this.cache.delete(path);
      this.fs.writeAtomic(path, text, 0o600);
      try {
        const st = this.fs.statSync(path, { bigint: true });
        this.cache.set(path, {
          ok: true,
          stamp: { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino },
          value: frozen(JSON.parse(text)) as Record<string, unknown>,
        });
      } catch {
        // Left uncached: the next read loads the file.
      }
    });
  }

  private load(path: string): CacheEntry | null {
    let st: Stamp;
    try {
      const raw = this.fs.statSync(path, { bigint: true });
      st = { mtimeNs: raw.mtimeNs, size: raw.size, ino: raw.ino };
    } catch (e) {
      this.cache.delete(path);
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    const hit = this.cache.get(path);
    if (hit !== undefined && sameStamp(hit.stamp, st)) return hit;
    let text: string;
    try {
      text = this.fs.readFileSync(path, 'utf8');
    } catch (e) {
      this.cache.delete(path);
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      const entry: CacheEntry = { ok: false, stamp: st, error: e instanceof Error ? e : new Error(String(e)) };
      this.cache.set(path, entry);
      return entry;
    }
    if (!isObject(parsed)) {
      const entry: CacheEntry = { ok: false, stamp: st, error: new Error(`${basename(path)} is not an object`) };
      this.cache.set(path, entry);
      return entry;
    }
    const entry: CacheEntry = { ok: true, stamp: st, value: frozen(parsed) as Record<string, unknown> };
    this.cache.set(path, entry);
    return entry;
  }
}

export const configStore = new ConfigStore();
