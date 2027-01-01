// Error reports: what error.jsonl and agentd-error.jsonl gained is made into reports (common/report.ts) and sent, each failure
// once a day. Nothing is sent before the user was told of it, with the switch off, or from a checkout. A trouble of this
// file's own is a log line, never a record.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson, isObject } from '../common/json.ts';
import { ERROR_FILES } from '../common/log-line.ts';
import { isReport, type Machine, type Reading, type Report, reportOf, signatureOf, type Vocabulary } from '../common/report.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { settingValues } from '../common/settings.ts';
import { configStore } from './config-store.ts';
import { readJson, writeJson } from './files.ts';
import { readTail } from './ops/logs.ts';

export const REPORTING = { every: 3600, perDay: 10, tail: 2 << 20, giveUpDays: 7, keptDays: 30 } as const;
/** A count line's time is its last repeat's, written up to a minute later (common/error-record.ts). */
const LATE_MS = 120_000;
const DAY_MS = 86_400_000;
/** config.json's key for a `from` that reports.json did not take. */
const FROM_KEY = 'error_reports_from';

interface Sent { at: string; report: Report }
/** `told`: the notice has been on screen. `from`: failures before it are never reported; null while the switch is off.
 *  `seen`: those before it have been gone through. */
interface State { told: boolean; from: number | null; seen: number; sent: Sent[] }

export interface ReportsOptions {
  supportDir: string;
  configPath: string;
  /** Where reports go; empty: nowhere. */
  url: string;
  on(): Switch;
  machine(): Promise<{ os: string | null; machine: Machine }>;
  /** How the machine was just before the failure of a record's line. */
  around(line: Record<string, unknown>): { reading: Reading | null; woke: boolean };
  words: Vocabulary;
  /** The answer's status; throws when none came. */
  post(url: string, body: string): Promise<number>;
  log(line: string): void;
  now?: () => number;
}

/** The switch as config.json has it now, null while that cannot be read: what it last said may have been turned off since.
 *  `default`: on, as the user never moved it, or as a new config.json stands in for a damaged one. */
type Switch = boolean | 'default' | null;

export function reportsOn(configPath: string): Switch {
  try {
    const { send_error_reports: on } = settingValues(configStore.readStrict(configPath));
    return on === undefined ? 'default' : on === true;
  } catch {
    return null;
  }
}

export class Reports {
  private readonly o: ReportsOptions;
  private readonly now: () => number;
  private readonly path: string;
  /** What reports.json holds, or should where it cannot be written: off stays off, and what went out is known. */
  private state: State = { told: false, from: null, seen: 0, sent: [] };
  /** The last write of `state` failed. */
  private unwritten = false;
  /** reports.json is there and could not be read: `state` is not what it holds. */
  private unread: boolean;
  /** The switch was off while `unread`. */
  private wasOff = false;
  /** While `unread`: the switch was on at the last look. */
  private onLast = false;
  private sending: Promise<void> | null = null;
  private clears = 0;

  constructor(options: ReportsOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.path = join(options.supportDir, 'logs', 'reports.json');
    this.unread = !this.read();
  }

  /** Takes what reports.json holds; false when it is there and cannot be read. */
  private read(): boolean {
    const s = readJson(this.path, this.o.log);
    if (s === null) return false;
    const { [FROM_KEY]: least } = configStore.peek(this.o.configPath) ?? {};
    this.state = { told: s.told === true, from: typeof s.from === 'number' ? Math.max(s.from, typeof least === 'number' ? least : 0) : null, seen: typeof s.seen === 'number' ? s.seen : 0,
      sent: (Array.isArray(s.sent) ? s.sent : []).filter((x): x is Sent => isObject(x) && typeof x.at === 'string' && isReport(x.report)) };
    return true;
  }

  private write(change: Partial<State>): void {
    this.state = { ...this.state, ...change };
    this.unwritten = !writeJson(this.path, this.state, this.o.log);
  }

  /** Has config.json hold that reports begin now: reports.json may still have the time before the switch was off. */
  private keepFrom(): void {
    try {
      configStore.update(this.o.configPath, (doc) => ({ ...doc, [FROM_KEY]: this.now() }));
    } catch (e) {
      this.o.log(`error reports: config.json did not take when they were turned on: ${errorText(e)}`);
    }
  }

  /** What the pages show: whether this build can send, whether the notice is due, and every report sent in the last 30 days, the newest first. */
  view(): { available: boolean; due: boolean; sent: Sent[] } {
    this.follow();
    const { told, sent } = this.state;
    return { available: this.o.url !== '', due: !this.unread && !told && this.o.url !== '' && !!this.o.on(), sent: sent.toReversed() };
  }

  /** The notice has been on screen. */
  told(): void {
    this.write({ told: true, from: this.o.on() ? this.now() : null });
  }

  /** The switch may have moved: off forgets what was not sent, on begins with the next failure. One that is on again without
   *  the user, after a reset of the settings, is told of again first. What went out over 30 days ago is forgotten. */
  follow(): void {
    const on = this.o.on();
    if (this.unread) {
      this.wasOff ||= !on;
      if (!this.read()) {
        if (on && this.wasOff && !this.onLast) this.keepFrom();
        this.onLast = !!on;
        return;
      }
      this.unread = false;
      if (this.wasOff) this.write({ from: null });
    } else if (this.unwritten) this.write({});
    const { told, from, sent } = this.state;
    const kept = sent.filter((x) => this.now() - Date.parse(x.at) < REPORTING.keptDays * DAY_MS);
    if (kept.length < sent.length) this.write({ sent: kept });
    if (!told) return;
    if (on === 'default' && from === null) this.write({ told: false });
    else if (!!on !== (from !== null)) this.write({ from: on ? this.now() : null });
    else return;
    if (on && this.unwritten) this.keepFrom();
  }

  /** The user cleared the logs. */
  clear(): void {
    this.clears += 1;
    this.follow();
    const { told } = this.state;
    for (const path of [this.path, `${this.path}.unreadable`]) rmSync(path, { force: true });
    this.state = { told: false, from: null, seen: 0, sent: [] };
    this.unread = this.unwritten = false;
    if (told) this.told();
  }

  /** Sends what is new. */
  send(): Promise<void> {
    this.sending ??= this.sweep().catch((e) => this.o.log(`error reports: ${errorText(e)}`)).finally(() => { this.sending = null; });
    return this.sending;
  }

  private async sweep(): Promise<void> {
    if (this.o.url === '') return;
    this.follow();
    const began = this.now(), { from, seen, sent } = this.state, { clears } = this;
    if (from === null) return;
    const { os, machine } = await this.o.machine();
    if (os === null) return;
    const today = new Date(began).toISOString().slice(0, 10);
    const done = new Set(sent.filter((x) => x.at.startsWith(today)).map((x) => signatureOf(x.report)));
    let room = REPORTING.perDay - done.size;
    for (const report of this.found(from, Math.max(from, seen - LATE_MS, began - REPORTING.giveUpDays * DAY_MS), { os, machine })) {
      if (done.has(signatureOf(report))) continue;
      if (room-- <= 0) break;
      // Checked again right before each: the switch may have moved while the last one was on its way.
      if (this.state.from !== from || !this.o.on()) return;
      const status = await this.o.post(this.o.url, JSON.stringify(report));
      if (status === 429 || status >= 500) throw new Error(`the receiver answered ${status}`);
      if (status >= 400) this.o.log(`error report refused with ${status}`);
      if (this.clears !== clears) return;
      this.write({ sent: [...this.state.sent, { at: new Date(this.now()).toISOString(), report }] });
    }
    if (this.state.from === from) this.write({ seen: began });
  }

  /** The reports of the failures since `since` that are in none sent yet, those of one signature as one. */
  private found(from: number, since: number, on: { os: string; machine: Machine }): Report[] {
    const sentAt = new Map(this.state.sent.map((x) => [signatureOf(x.report), Date.parse(x.at)]));
    const groups = new Map<string, { line: Record<string, unknown>; count: number }>();
    for (const name of Object.values(ERROR_FILES)) {
      const path = join(this.o.supportDir, 'logs', name);
      for (const text of [`${path}.1`, path].flatMap((file) => readTail(file, REPORTING.tail).split('\n'))) {
        const line = parseJson(text);
        if (!isObject(line) || typeof line.t !== 'string') continue;
        const at = Date.parse(line.t);
        if (!(at > since)) continue;
        const report = reportOf(line, on, 1, this.o.words);
        if (report === null) continue;
        const key = signatureOf(report);
        if (at <= (sentAt.get(key) ?? 0)) continue;
        // A count line this near `from` can hold repeats from before it.
        const n = typeof line.count === 'number' && at - LATE_MS >= from ? line.count : 1;
        groups.set(key, { line, count: (groups.get(key)?.count ?? 0) + n });
      }
    }
    return [...groups.values()].map(({ line, count }) => reportOf(line, on, count, this.o.words, this.o.around(line))!);
  }
}
