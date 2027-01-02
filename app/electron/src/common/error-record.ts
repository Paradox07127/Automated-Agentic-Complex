// `<support>/logs/error.jsonl`: one JSON line per error the shell sees, with a stable `code` (docs/architecture/shell.md
// 「错误记录」), and repeats within a minute folded into a count. No prompt text, tool input, op arguments or secrets.
import type { FaultStage } from '../../../../protocol/errors/errors.generated.ts';
import { cut } from './json.ts';
import type { Fault, Link } from '../../../../protocol/errors/fault.ts';

type ErrorComponent = 'shell' | 'renderer-link' | 'bridge' | 'page' | 'agentd' | 'host' | 'helper';

/** Every `code` a record may carry, and what its `message` is; a writer uses only these. */
const ERROR_CODES = {
  op_failed: 'a bridge op answered the page with an error: `<op> <bridge code>`, `detail` the i18n key of the reason when it is a fixed sentence of the shell, `req` the op',
  host_exit: 'the renderer exited on its own: `status=<n>` or `signal=<name>`, `detail` its last `error:` line',
  host_message_rejected: 'the host link dropped a C3 message against the contract: `type=<type> why=<field or reason>`',
  permission_denied: 'the helper lacks a system grant: `<grant> <op>`, `req` the op',
  page_exception: 'a page threw: `[<route>: ]<error>`, `detail` its first component frame or its source',
  shell_exception: 'the main process threw: `<error>`, `detail` its first stack frame',
  shell_process_gone: 'a process of the shell ended on its own, `<type> <reason> status=<n>` (`main <exception>`: the main process, in the run before), or a page hung: `page <surface> unresponsive`',
  agentd_exit: 'agentd exited on its own, not on an `error: <code>` line of its own (that code is its state): `status=<n>` or `signal=<name>`, `detail` its last traceback or other `error:` line',
  agentd_unresponsive: 'agentd ran but stopped answering, and the shell ended it to start it again: `no /health answer for <n> s: ` and how it ended, as in agentd_exit',
  helper_exit: 'the platform helper exited on its own, `detail` the tail of its stderr, or the shell ended it, `detail` why, `req` the op without an answer: `status=<n>` or `signal=<name>`',
  part_failed: 'the renderer or the helper failed at a part of its work and went on: the part (protocol/errors/faults.json `parts`) or the helper\'s op or event, also in `req`, `detail` the error',
  switch_failed: 'a character switch failed: `<from> -> <to> <code>`, `<code>` from protocol/errors/errors.json, `detail` its detail',
  preview_failed: 'the live preview failed: `<character> <code>`, `<code>` from protocol/errors/errors.json, `detail` its detail',
  install_failed: 'an update was not found, downloaded or put in (`stage`): `update`, `detail` the reason',
  internal_error: 'a tool of agentd died of an error of its own: `<script> <command>`, `detail` the end of its stderr',
  startup_failed: 'a part of the app did not start: `<part> <why>`, `detail` the reason',
  import_failed: 'a character package was not imported: `<code>` from protocol/errors/errors.json, `detail` its detail',
} as const;

type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorInput {
  component: ErrorComponent;
  code: ErrorCode;
  message: string;
  detail?: string;
  req?: string;
  stage?: FaultStage;
  /** The status or signal a process ended with. */
  exit?: number | string;
  /** When it failed, in ms; now when absent. */
  at?: number;
  /** The process that failed, and the seconds it had run. */
  pid?: number;
  up?: number;
  fault?: Partial<Fault>;
  /** The build that failed, when it is not the one that records. */
  build?: string;
}

/** One line of error.jsonl: `t` ISO time, `count` how many of these the line stands for. A count line's `t` is its last
 *  repeat's, up to a minute before it is written, so the file is not in time order; its readers sort by `t`. */
interface ErrorRecord extends Omit<ErrorInput, 'fault' | 'at'>, Partial<Fault> {
  t: string;
  count: number;
  build?: string;
  errors?: Link[];
}

/** `windowMs`: repeats of a (component, code, message, stage, exit, cause, errno, place) within it fold into one count line; message and detail are cut to these. */
export const ERROR_LOG = { windowMs: 60_000, maxMessage: 300, maxDetail: 500 } as const;

/** The first occurrence of a (component, code, message, stage, exit, cause, place) is written at once; its repeats are one line with their count when
 *  its minute is over, and while they go on, one line a minute. `flush` is to be called at least once a minute. */
export class ErrorLog {
  private readonly write: (line: string) => void;
  private readonly now: () => number;
  private readonly open = new Map<string, { start: number; repeats: number; last: ErrorInput; lastAt: number }>();

  private readonly build: string | undefined;

  constructor(write: (line: string) => void, now: () => number = Date.now, build?: string) {
    this.write = write;
    this.now = now;
    this.build = build;
  }

  record({ at = this.now(), ...input }: ErrorInput): void {
    this.flush();
    const e: ErrorInput = { ...input, message: cut(input.message, ERROR_LOG.maxMessage),
      ...(input.detail !== undefined && { detail: cut(input.detail, ERROR_LOG.maxDetail) }) };
    const key = JSON.stringify([e.component, e.code, e.message, e.stage, e.exit, e.fault?.cause, e.fault?.errno, e.fault?.errors]);
    const held = this.open.get(key);
    if (held) {
      held.repeats += 1;
      held.last = e;
      held.lastAt = at;
      return;
    }
    this.open.set(key, { start: this.now(), repeats: 0, last: e, lastAt: at });
    this.line(e, at, 1);
  }

  /** Writes the count of each minute that is over (every one with `all`, as at quit). */
  flush(all = false): void {
    const at = this.now();
    for (const [key, held] of this.open) {
      if (!all && at - held.start < ERROR_LOG.windowMs) continue;
      if (held.repeats === 0 || all) this.open.delete(key);
      if (held.repeats === 0) continue;
      this.line(held.last, held.lastAt, held.repeats);
      held.start = at;
      held.repeats = 0;
    }
  }

  private line(e: ErrorInput, at: number, count: number): void {
    const { fault, build = this.build, ...told } = e;
    const r: ErrorRecord = { t: new Date(at).toISOString(), ...told, ...fault, ...(build !== undefined && { build }), count };
    this.write(`${JSON.stringify(r)}\n`);
  }
}

/** At most one log line a minute per key: the first at once; the repeats within its minute are counted onto the next line
 *  that goes out. */
export class LineLimiter {
  private readonly seen = new Map<string, { at: number; skipped: number }>();

  /** The line to write now, or null. `now` in ms. */
  pass(key: string, line: string, now: number): string | null {
    const s = this.seen.get(key);
    if (s && now - s.at < ERROR_LOG.windowMs) {
      s.skipped += 1;
      return null;
    }
    this.seen.set(key, { at: now, skipped: 0 });
    return s && s.skipped > 0 ? `${line} (+${s.skipped} more)` : line;
  }
}
