// `<agentd_state_dir>/blacklist.json` for the attention heartbeat.
import { readFileSync, statSync } from 'node:fs';
import { type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../../common/attention.ts';
import type { ErrorInput } from '../../common/error-record.ts';

export class BlacklistFile {
  private readonly path: string;
  private readonly record: ((e: ErrorInput) => void) | undefined;
  private readonly recorded = new Set<string>();
  private stamp: string | null = null;
  private current: BlacklistRules = EMPTY_BLACKLIST;

  /** `record`: gets a `blacklist_pattern_invalid` record once for each title rule the shell cannot read. */
  constructor(path: string, record?: (e: ErrorInput) => void) {
    this.path = path;
    this.record = record;
  }

  /** Read again when `(ino, size, mtimeNs)` changes; no file, an unreadable file, or invalid/non-object JSON fails closed to
   *  the empty allow list, which reads nothing. */
  rules(): BlacklistRules {
    let stamp: string;
    try {
      const st = statSync(this.path, { bigint: true });
      stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      this.stamp = null;
      return this.current = EMPTY_BLACKLIST;
    }
    if (stamp === this.stamp) return this.current;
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
    return this.current;
  }
}
