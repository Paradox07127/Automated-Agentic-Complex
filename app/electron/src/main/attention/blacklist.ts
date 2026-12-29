// `<agentd_state_dir>/blacklist.json`, which agentd writes.
import { readFileSync, statSync } from 'node:fs';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import { type BlacklistRules, HIDE_ALL, NO_ENTRIES, parseBlacklist, parseUserEntries } from '../../common/attention.ts';
import { configStore } from '../config-store.ts';
import { writeAtomic } from '../files.ts';

const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

const UNREADABLE = { rules: HIDE_ALL, user: NO_ENTRIES };

export class BlacklistFile {
  private readonly path: string;
  private stamp: string | null = null;
  private current = UNREADABLE;

  constructor(path: string) {
    this.path = path;
  }

  /** Every entry; no file, an unreadable file, or invalid/non-object JSON hides every window. */
  rules(): BlacklistRules { return this.read().rules; }

  /** Only what the user added, for a collaboration; the same object while the file is unchanged. */
  userEntries(): BlacklistRules { return this.read().user; }

  /** Read again when `(ino, size, mtimeNs)` changes. */
  private read(): typeof UNREADABLE {
    let stamp: string;
    try {
      const st = statSync(this.path, { bigint: true });
      stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      this.stamp = null;
      return this.current = UNREADABLE;
    }
    if (stamp === this.stamp) return this.current;
    try {
      const file = read(this.path);
      this.current = { rules: parseBlacklist(file), user: parseUserEntries(file) };
      this.stamp = stamp;
    } catch {
      this.stamp = null;
      this.current = UNREADABLE;
    }
    return this.current;
  }
}

/** What an earlier version left in the file `path` for the user to hear about: `onlyListed`, a list of the only windows to
 *  read, which hides every window until `forgetOnlyListed`; `patterns`, title rules to write again as plain text. */
export function leftFromBefore(path: string): { onlyListed: boolean; patterns: boolean } {
  let file: Record<string, unknown> | null = null;
  try {
    file = asObject(read(path));
  } catch { /* a file that cannot be read has its own error */ }
  const old: unknown = file?.title_patterns;
  return { onlyListed: file?.mode === 'allow',
    patterns: Array.isArray(old) && old.some((rule) => typeof rule === 'string' && (rule === '' || /[\\^$.|?*+()[\]{}]/.test(rule))) };
}

/** Switches Screen Awareness off while the file still has a list of the only windows to read; whether it did. */
export function stopAwarenessOfOnlyListed(configPath: string, path: string): boolean {
  if (!leftFromBefore(path).onlyListed) return false;
  configStore.update(configPath, (saved) => ({ ...saved, plugins: { ...asObject(saved.plugins), screen_awareness: false } }));
  return true;
}

/** From now on the exclusion list decides alone. The old list stays in the file. */
export function forgetOnlyListed(path: string): void {
  const { mode: _mode, ...file } = read(path) as Record<string, unknown>;
  writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
}
