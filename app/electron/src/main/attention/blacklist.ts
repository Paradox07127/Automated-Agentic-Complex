// `<agentd_state_dir>/blacklist.json` for the attention heartbeat.
import { type FSWatcher, readFileSync, statSync, watch as watchFs } from 'node:fs';
import { basename, dirname } from 'node:path';
import { type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../../common/attention.ts';
import type { ErrorInput } from '../../common/error-record.ts';

export class BlacklistFile {
  private readonly path: string;
  private readonly record: ((e: ErrorInput) => void) | undefined;
  private readonly recorded = new Set<string>();
  private stamp: string | null = null;
  private current: BlacklistRules = EMPTY_BLACKLIST;
  private dirty = true;
  private watcher: FSWatcher | null = null;

  /** `record`: gets a `blacklist_pattern_invalid` record once for each title rule the shell cannot read. */
  constructor(path: string, record?: (e: ErrorInput) => void) {
    this.path = path;
    this.record = record;
  }

  /** Watches the file's directory so a save that keeps the stamp is read again too. */
  watch(): this {
    if (this.watcher !== null) return this;
    const target = basename(this.path);
    try {
      this.watcher = watchFs(dirname(this.path), (_event, filename) => {
        if (!filename || filename === target) this.dirty = true;
      });
      this.watcher.unref();
    } catch {
      this.watcher = null;
    }
    return this;
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    this.dirty = true;
  }

  /** Read again when `(ino, size, mtimeNs)` changes, checked at every call because the watcher reports a save only later,
   *  or when the watcher saw a change; no file, an unreadable file, or invalid/non-object JSON fails closed to the empty
   *  allow list, which reads nothing. */
  rules(): BlacklistRules {
    let stamp: string;
    try {
      const st = statSync(this.path, { bigint: true });
      stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      this.stamp = null;
      this.current = EMPTY_BLACKLIST;
      this.dirty = false;
      return this.current;
    }
    if (stamp === this.stamp && !this.dirty) return this.current;
    try {
      this.current = parseBlacklist(JSON.parse(readFileSync(this.path, 'utf8')), (rule, why) => {
        if (this.recorded.has(rule)) return;
        this.recorded.add(rule);
        this.record?.({ component: 'shell', code: 'blacklist_pattern_invalid', message: `blacklist.json title pattern not read: ${why}`,
          detail: `title rule ${JSON.stringify(rule)} in ${this.path}: ${why}` });
      });
    } catch {
      this.current = EMPTY_BLACKLIST;
    }
    this.stamp = stamp;
    this.dirty = false;
    return this.current;
  }
}
