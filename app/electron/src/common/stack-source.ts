// The desktop stack's cards: agentd's `/approvals` and `/tasks`, polled, with
// `/agent/interactions`, `/agent/tasks` and `/commitments` read at start and on feed events, and the feed's `announce`s,
// pushed to the pages as `stack.onCards` payloads; `stack.decide` and `collapse` over them; and the
// cards the shell raises itself: avatar loading, computer use, voice hint, 屏幕识读 receipt, drop and resume notices. What
// goes to a system notification goes through `notifier`; without one it is taken as handled and shows nothing.
import { BridgeFailure } from './bridge.ts';
import type { AgentdApi } from './c6.ts';
import type { ComputerUsePanelState, ComputerUsePhase } from './computer-control.ts';
import { i18n } from './i18n.ts';
import type { Cancel, EventSource, StreamEvent } from './page.ts';
import type { VoiceHint } from './push-to-talk.ts';
import { agentdError } from './routes.ts';
import {
  AGENT_NAMES, type CodingTask, codingCard, type Commitment, type Delivery, deliveryCard, deliveryTitle, dropItems,
  type HandedItem, type Interaction, isDecidable, isDecided, isHidden, mainRoute, ms, questionCard, questionsOf, reviewCard, type TaskRow, VOICE_BASE_ID,
  VOICE_HINT_ID, voiceBaseCard, voiceCard,
} from './stack-cards.ts';

type Json = Record<string, unknown>;
export type NotifyMode = 'sound' | 'card' | 'silent';
export type AnnounceKind = 'done' | 'waiting' | 'error' | 'brief' | 'reminder';
/** `notify_*` per announcement kind and `system_notifications`, read on each announcement. */
export interface Notify { modes: Partial<Record<AnnounceKind, NotifyMode>>; systemNotifications?: boolean }

/** One system notification (SystemNotifier's `Announcement` with the sound its mode gives); `id` names it for `withdraw` and
 *  `StackSource.notificationPath`. */
export interface SystemNote {
  id: string; kind: AnnounceKind; text: string; sound: boolean; sessionId: string | null; traceId: string | null; commitmentId: string | null;
}

export interface StackSourceOptions {
  request: AgentdApi['text'];
  notify(): Notify;
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  playSound(): void;
  /** Posts and takes back system notifications; `post` resolves true once the system added it. */
  notifier?: { post(note: SystemNote): Promise<boolean>; withdraw(ids: string[]): void };
  /** Epoch ms. */
  clock?(): number;
  /** ms between `/approvals` reads while a panel shows the cards. */
  pollInterval?: number;
}

export interface Approval {
  request_id: string; generation: number; display_session?: string | null; source?: string | null; session_id?: string | null;
  tool_name?: string | null; tool_summary?: string | null; kind?: string | null; content_preview?: string | null; cwd?: string | null;
  danger_rule?: string | null; trace_id?: string | null; status: string; summary_truncated: boolean; dangerous: boolean;
  summary_length?: number | null; options: string[]; session_scope?: { kind: string; detail?: string | null } | null;
  window_s: number; seconds_left: number;
  dispatch?: { target?: string; cwd?: string; prompt?: string; source?: string; utterance?: string | null; mode?: string;
    modes?: string[]; verify_cmd?: string | null } | null;
}
type Occurrences = Record<string, number>;

function occurrences(value: unknown): Occurrences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, revision]) => Number.isSafeInteger(revision) && revision > 0));
}

interface Announce {
  seq: number; level: string; headline: string; detail?: string | null; session_id?: string | null; trace_id?: string | null;
  project?: string | null; kind?: string | null; state?: string | null;
  /** A reminder's commitment id; of any other kind, the ledger task of its dispatch. */
  origin?: string | null;
  /** Every commitment a `reminder_due` merges; set on every `reminder_due`. */
  commitment_revisions?: Occurrences | null;
  /** A reminder due during quiet: shown without sound. */
  silent?: boolean | null;
}

/** What a card was built from. */
type Record_ =
  | { kind: 'approval'; approval: Approval; fetchedAt: number }
  | { kind: 'question'; question: Interaction }
  | { kind: 'review'; row: TaskRow; delivery: Delivery }
  | { kind: 'codingReview'; task: CodingTask }
  | { kind: 'delivery'; row: TaskRow; delivery: Delivery }
  | { kind: 'reminder'; commitment: Commitment }
  | { kind: 'notice' }
  | { kind: 'computerUse' }
  | { kind: 'voiceHint'; hint: VoiceHint };
/** `native`: cards the shell raises itself (computer use, voice hint, avatar loading, its notices, the test approval); `stop`
 *  keeps them. */
type Part = 'approvals' | 'questions' | 'deliveries' | 'coding' | 'reminders' | 'announce' | 'native';
interface Entry {
  record: Record_; card: Json; at: number; title: string; part: Part; key: string; live: boolean; collapsed: boolean;
  receipt: string | null; outcome: { kind: string; at: number; text: string | null } | null; decided: boolean; until: number | null;
}
interface Fresh { id: string; key: string; record: Record_; card: Json; at: number; title: string }

const waits = (r: Record_) => r.kind === 'approval' || r.kind === 'question' || r.kind === 'review' || r.kind === 'codingReview';
/** A broker approval or a role's exact-call approval: both carry an `outcome`. */
const isApproval = (r: Record_) => r.kind === 'approval' || (r.kind === 'question' && r.question.kind === 'approval');
const deliveryOf = (r: Record_ | undefined) => (r?.kind === 'review' || r?.kind === 'delivery' ? r.delivery : null);

/** StackSource.AvatarLoading; `title` is the stage's, e.g. 正在加载角色; a failure's `code` and `detail` where known. */
export type AvatarLoading =
  | { kind: 'hidden' }
  | { kind: 'loading'; character: string; title: string }
  | { kind: 'recovering'; character: string; seconds: number }
  | { kind: 'failed'; message: string; code?: string; detail?: string };

/** The loading card's title by the startup status's `stage`. */
export const AVATAR_STAGE_TITLES: Readonly<Record<string, string>> = {
  get starting() { return i18n.t('appCommon:stack.stages.starting'); },
  get loading_character() { return i18n.t('appCommon:stack.stages.loading_character'); },
  get loading_animations() { return i18n.t('appCommon:stack.stages.loading_animations'); },
  get preparing_graphics() { return i18n.t('appCommon:stack.stages.preparing_graphics'); },
  get connecting() { return i18n.t('appCommon:stack.stages.connecting'); },
  get ready() { return i18n.t('appCommon:stack.stages.ready'); },
  get failed() { return i18n.t('appCommon:stack.stages.failed'); },
};

export const TEST_APPROVAL_ID = 'settings-test-approval';
const AVATAR_LOADING_ID = 'avatar-loading';
const COMPUTER_USE_ID = 'computer-use';
/** ComputerUsePhase.title of the phases that show the computer use card. */
const COMPUTER_USE_TITLES: Partial<Record<ComputerUsePhase, string>> = {
  get observing() { return i18n.t('appCommon:stack.computerUse.observing'); },
  get executing() { return i18n.t('appCommon:stack.computerUse.executing'); },
  get verifying() { return i18n.t('appCommon:stack.computerUse.verifying'); },
  get paused() { return i18n.t('appCommon:stack.computerUse.paused'); },
};
const LOOK_LIFE_MS = 2_000;
const ELSEWHERE = '已在别处处理';
const EXPIRED = '已过期';
const LINGER_MS = 8_000;
const HISTORY_LIMIT = 20;
const DONE_LIFE_MS = 20_000;
const BRIEF_LIFE_MS = 30_000;
const DELIVERY_LIFE_MS = 30_000;
const VOICE_RESULT_LIFE_MS = 2_500;
/** The same speech failure is shown once in this long. */
const SPEECH_FAILED_EVERY_MS = 10 * 60_000;
/** Feed `speech_failed` reasons with words of their own; any other is a failed connection. */
const SPEECH_FAILURES = ['http_401', 'http_503'] as const;
const speechFailure = (reason: unknown) => i18n.t(typeof reason === 'string' && (SPEECH_FAILURES as readonly string[]).includes(reason)
  ? `appCommon:stack.speech.${reason as typeof SPEECH_FAILURES[number]}` : 'appCommon:stack.speech.unreachable');
/** Where a click on a reminder's system notification lands. */
const REMINDERS_PATH = '/overview?focus=reminders';
export const HIDDEN_POLL_MS = 5_000;
/** With a feed, `/approvals` and `/tasks` are read this often, only while an approval or coding card is live or agentd has not
 *  answered since it went away. */
const SAFETY_POLL_MS = 30_000;
/** How many announcement `seq`s are remembered so a repeated one gets its first answer. */
const ANNOUNCED_KEEP = 512;

const titleOf = (a: Approval) => `${a.tool_name ?? ''}: ${a.tool_summary ?? ''}`;

/** What is asked before `verdict` on `a` goes out: anything but a deny of a dangerous call, or a dispatch let write its
 *  workspace (`mode`, else the card's); null when it needs no gesture. */
export function approvalQuestion(a: Approval, verdict: unknown, mode: unknown): string | null {
  if (verdict !== 'deny' && a.dangerous) return i18n.t('appCommon:stack.approveDangerous', { summary: a.tool_summary ?? titleOf(a) });
  if (verdict !== 'deny' && a.kind === 'dispatch' && (typeof mode === 'string' ? mode : a.dispatch?.mode) === 'workspace_write') {
    return i18n.t('appCommon:stack.allowWorkspaceWrite', { prompt: a.dispatch?.prompt ?? '' });
  }
  return null;
}

/** What is asked before `answers` to `q` go out: anything but a refusal of a dangerous exact-call approval; null when it
 *  needs no gesture. */
export function answerQuestion(q: Interaction, answers: Record<string, unknown>): string | null {
  const refuses = ([id, a]: [string, unknown]) => verdictOf(q, id, a) === 'deny' || (Array.isArray(a) && a.length === 1 && a[0] === 'deny');
  if (q.kind !== 'approval' || q.data?.dangerous !== true || Object.entries(answers).every(refuses)) return null;
  return i18n.t('appCommon:stack.approveDangerous', { summary: q.data.preview_text ?? questionsOf(q)[0]?.question ?? '' });
}

/** The verdict a single-label answer to question `id` of an exact-call approval gives: its option's place in
 *  approval_answers, which agentd reads as allow / deny on a row that lacks it. */
function verdictOf(q: Interaction, id: string, answer: unknown): string | null {
  if (!Array.isArray(answer) || answer.length !== 1) return null;
  const at = (questionsOf(q).find((x) => x.id === id)?.options ?? []).findIndex((o) => o.label === answer[0]);
  return at < 0 ? null : (q.data?.approval_answers ?? ['allow', 'deny'])[at] ?? null;
}

/** A path segment, `:`, `/`, `?`, `%`, `=` and `+` escaped; null for a value no route can name. `:` matters for ids that
 *  carry one: /sessions matches `own:…` unescaped (web bridge/agentd.ts `seg` keeps it), so a session id cannot go here. */
export function segment(value: string): string | null {
  if (value === '' || new TextEncoder().encode(value).length > 2048) return null;
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** fetched_at − (window_s − seconds_left) s: the broker keeps no epoch start. */
function approvalSince(a: Approval, fetchedAt: number): number {
  return fetchedAt - ms(a.window_s - a.seconds_left);
}

export function approvalCard(a: Approval, fetchedAt: number): Json {
  const agent = AGENT_NAMES[a.source ?? ''] ?? a.source ?? '';
  const dispatch = a.kind === 'dispatch';
  const item: Json = {
    id: a.request_id, kind: 'approval', task_id: dispatch ? `task:${a.request_id}` : null, title: titleOf(a),
    source: a.display_session ? `${agent} · ${a.display_session}` : agent, since: approvalSince(a, fetchedAt), generation: a.generation,
    approval_kind: dispatch ? 'dispatch' : 'tool', agent: a.source ?? '', display_session: a.display_session ?? null,
    session_id: a.session_id ?? '', tool: a.tool_name ?? '', summary_truncated: a.summary_truncated, cwd: a.cwd ?? null,
    dangerous: a.dangerous, options: a.options,
    session_scope: a.session_scope ? { kind: a.session_scope.kind, detail: a.session_scope.detail ?? '' } : null,
    dispatch: a.dispatch ? {
      target: a.dispatch.target ?? '', cwd: a.dispatch.cwd ?? '', prompt: a.dispatch.prompt ?? '', source: a.dispatch.source ?? '',
      utterance: a.dispatch.utterance ?? null, modes: a.dispatch.modes ?? [], mode: a.dispatch.mode ?? '', verify_cmd: a.dispatch.verify_cmd ?? null,
    } : null,
    status: a.status, window_s: a.window_s, seconds_left: a.seconds_left, fetched_at: fetchedAt,
    scope_ok: a.options.includes('allow_session'),
  };
  if (a.tool_summary != null) item.cmd = a.tool_summary;
  if (a.content_preview != null) item.content_preview = a.content_preview;
  if (a.summary_length != null) item.orig_len = a.summary_length;
  if (a.danger_rule != null) item.danger_rule = a.danger_rule;
  if (a.trace_id != null) item.trace_id = a.trace_id;
  // Own sessions and dispatches open their task; anything else is an external terminal session.
  const own = dispatch || a.display_session?.startsWith('own:') === true;
  return { id: a.request_id, kind: 'approval', item, session: own ? 'task' : 'terminal', task_id: null };
}

/** The chat window shows these, the stack page leaves them out. */
function isChatCard(card: Json): boolean {
  return card.kind === 'notice' && card.variant !== 'computer';
}

function parse<T>(body: string): T | null {
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

export class StackSource implements EventSource {
  pendingCount = 0;
  /** Whether a panel that shows the cards is up; while none is, `/approvals` and `/tasks` are read every `HIDDEN_POLL_MS`. */
  shown: () => boolean = () => true;
  onCount: (n: number) => void = () => {};
  /** The ids of the stack page's cards (no chat window cards) on each push; once stopped only the shell's own. */
  onPush: (ids: string[]) => void = () => {};
  /** 下载 or 重试 on the voice hint's recognition model ask or failed download. */
  onVoiceDownload: () => void = () => {};

  private readonly options: StackSourceOptions;
  private readonly clock: () => number;
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private history: Json[] = [];
  /** Results of the last ANNOUNCED_KEEP announcements handled, by `seq`: the feed's, and the settings test message's. */
  private announced = new Map<number, boolean>();
  /** Progress announcement ids per agentd slot, so a terminal one takes them back. */
  private progress = new Map<string, string[]>();
  /** Announcement ids posted as system notifications. */
  private notified: string[] = [];
  /** `delivery_id#revision` already reported presented, or in flight. */
  private presented = new Set<string>();
  /** Delivery cards that ran out their time or went to a system notification; a later read does not bring them back. */
  private retired = new Set<string>();
  /** Card ids sent to a system notification instead of the stack. */
  private sentAway = new Map<string, number>();
  /** Retry failed notification acknowledgements on the next successful read, without posting the notification twice. */
  private unseen = new Map<string, number>();
  /** Card ids whose system notification the system did not add: they take their card. */
  private unposted = new Map<string, number>();
  /** What a click on each of those notifications opens; kept past `stop`, as the notifications are. */
  private awayPaths = new Map<string, string>();
  /** `bytes_total` of the base model ask the card shows, and of the last one the user closed. */
  private baseAsked: unknown;
  private baseDeclined: unknown;
  private subscribers = new Map<number, (e: StreamEvent) => void>();
  private lastSubscriber = 0;
  private lastBody: string | null = null;
  private loaded = false;
  private offline = false;
  /** Bumped by `stop`, so reads that started before it are dropped. */
  private epoch = 0;
  /** Bumped by every new poll, so the one it replaces does not schedule another. */
  private pollGen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Sweeps when the first card with a time is up: the polls stop while a feed has nothing live, and agentd may be gone. */
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private systemPaused = false;
  private feedCancel: Cancel | null = null;
  private hasFeed = false;
  private refreshing = false;
  private again = false;
  /** Numbers each list read as it starts; `applied` keeps, per list, the number of the read last synced. A poll and a feed
   *  event's read overlap, and one that started earlier and ends later would take back what the newer one found. */
  private reads = 0;
  private applied = new Map<Part, number>();
  /** When each speech failure, in words, last showed. */
  private speechFailures = new Map<string, number>();

  constructor(options: StackSourceOptions) {
    this.options = options;
    this.clock = options.clock ?? Date.now;
  }

  /** Reads everything once, then `/approvals` and `/tasks` every poll interval; `feed`'s events read the rest again and its
   *  `announce`s become cards. */
  start(feed: EventSource | null): void {
    if (this.running) return;
    this.running = true;
    this.hasFeed = feed !== null;
    this.feedCancel = feed?.subscribe((e) => this.handle(e), () => {
      this.announced.clear();
      this.requestRefresh();
    }) ?? null;
    if (!this.systemPaused) this.poll(true);
  }

  /** The screen locked or the Mac or its display asleep: no polls until it ends, then a read at once. */
  setSystemPaused(paused: boolean): void {
    if (paused === this.systemPaused) return;
    this.systemPaused = paused;
    if (!this.running) return;
    this.pollGen += 1;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!paused) this.poll(!this.loaded);
  }

  private hasActiveApprovalsOrTasks(): boolean {
    for (const id of this.order) {
      const e = this.entries.get(id);
      if (e?.live && (e.part === 'approvals' || e.part === 'coding')) return true;
    }
    return false;
  }

  private poll(full: boolean): void {
    const gen = ++this.pollGen;
    // A refresh that throws is a failed read like any other: the next poll still comes.
    void this.refresh(full).catch(() => {}).then(() => {
      if (!this.running || gen !== this.pollGen || this.systemPaused) return;
      if (this.hasFeed && this.options.pollInterval == null) {
        if (!this.hasActiveApprovalsOrTasks() && !this.offline) {
          this.timer = null;
          return;
        }
        this.timer = setTimeout(() => this.poll(false), SAFETY_POLL_MS);
        return;
      }
      const interval = this.options.pollInterval ?? 1000;
      this.timer = setTimeout(() => this.poll(false), this.shown() ? interval : Math.max(interval, HIDDEN_POLL_MS));
    });
  }

  /** A panel was shown or hidden: one that brings the cards up reads at once instead of after the hidden interval. */
  visibilityChanged(): void {
    if (!this.running || !this.shown() || this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.poll(false);
  }

  /** agentd is gone: drops agentd's cards and keeps the shell's own; with none of those it pushes the `offline` error, once
   *  until a read answers again. */
  stop(): void {
    this.running = false;
    this.pollGen += 1;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.feedCancel?.();
    this.feedCancel = null;
    this.epoch += 1;
    this.order = this.order.filter((id) => this.entries.get(id)?.part === 'native');
    for (const id of [...this.entries.keys()]) if (!this.order.includes(id)) this.entries.delete(id);
    this.announced.clear();
    this.progress.clear();
    this.presented.clear();
    this.sentAway.clear();
    this.unposted.clear();
    this.options.notifier?.withdraw(this.notified);
    this.notified = [];
    const wasOffline = this.offline;
    this.offline = true;
    this.loaded = false;
    if (wasOffline) return this.publish();
    this.lastBody = null;
    if (this.order.length > 0) return this.publish();
    this.updateCount();
    const event = this.errorEvent();
    for (const s of this.subscribers.values()) s(event);
    this.onPush([]);
  }

  subscribe(onEvent: (e: StreamEvent) => void, _onReload?: () => void): Cancel {
    const id = ++this.lastSubscriber;
    this.subscribers.set(id, onEvent);
    if (this.offline) onEvent(this.order.length > 0 ? this.cardsEvent() : this.errorEvent());
    else if (this.loaded) {
      onEvent(this.cardsEvent());
      this.presentShown();
    }
    return () => { this.subscribers.delete(id); };
  }

  private handle(e: StreamEvent): void {
    if (e.event === 'announce') this.announce(e.data);
    else if (e.event === 'commitment') {
      this.settleCommitment(e.data);
      this.requestRefresh();
    } else if (e.event === 'agent_interaction' || e.event === 'delivery' || e.event === 'approval' || e.event === 'task') this.requestRefresh();
  }

  /** A reminder cancelled, snoozed or completed elsewhere: its due card leaves for history at once, before the `/commitments`
   *  read, whose `handled_at` tells a settled reminder from a delivered one, comes back. */
  private settleCommitment(data: string): void {
    const c = parse<{ action?: string; commitment?: { id?: string } }>(data);
    const id = c?.commitment?.id;
    if (typeof id !== 'string' || !['cancelled', 'snoozed', 'completed'].includes(c?.action ?? '')) return;
    const now = this.clock();
    for (const x of [...this.order]) {
      const e = this.entries.get(x);
      if (e?.part === 'announce' && e.card.commitment_id === id) this.toHistory(x, now);
    }
    this.publish();
  }

  /** One full read at a time; a request during one runs one more after it. */
  requestRefresh(): void {
    if (this.refreshing) {
      this.again = true;
      return;
    }
    this.refreshing = true;
    void (async () => {
      do {
        this.again = false;
        await this.refresh().catch(() => {});
      } while (this.again);
      this.refreshing = false;
      this.resumePoll();
    })();
  }

  /** With a feed the 30 s read stops while nothing is live; an approval or coding card a feed event brought starts it again,
   *  replacing the next step of a poll still reading. */
  private resumePoll(): void {
    if (!this.running || this.systemPaused || !this.hasFeed || this.options.pollInterval != null || this.timer !== null
      || !this.hasActiveApprovalsOrTasks()) return;
    this.pollGen += 1;
    this.timer = setTimeout(() => this.poll(false), SAFETY_POLL_MS);
  }

  /** 404, or a 503 for a store agentd runs without (`no_tasks`, `no_commitments`; any 503 for `/approvals`), means none of
   *  these; any other failure keeps the cards it had. `pick` takes the list out of the reply; undefined is a failed read. */
  private async read<T>(path: string, pick: (body: Json) => T | undefined, any503 = false): Promise<T | 'absent' | 'failed'> {
    const epoch = this.epoch;
    let reply: { status: number; body: string };
    try {
      reply = await this.options.request('GET', path);
    } catch {
      return 'failed';
    }
    const body = parse<Json>(reply.body);
    if (reply.status === 404 || (reply.status === 503
      && (any503 || ['no_tasks', 'no_commitments'].includes(agentdError(reply.status, body).code)))) {
      if (epoch === this.epoch) this.offline = false;
      return 'absent';
    }
    const value = reply.status >= 200 && reply.status < 300 && body !== null && typeof body === 'object' ? pick(body) : undefined;
    if (value === undefined) return 'failed';
    if (epoch === this.epoch) this.offline = false;
    return value;
  }

  /** Every page of `/agent/tasks`. */
  private async readTasks(): Promise<TaskRow[] | 'absent' | 'failed'> {
    const rows: TaskRow[] = [];
    let path = '/agent/tasks?limit=50';
    for (;;) {
      const page = await this.read(path, (b) => (Array.isArray(b.tasks) ? b : undefined));
      if (page === 'absent' || page === 'failed') return page;
      rows.push(...page.tasks as TaskRow[]);
      const cursor = typeof page.next_cursor === 'string' ? segment(page.next_cursor) : null;
      if (cursor === null) return rows;
      path = `/agent/tasks?limit=50&cursor=${cursor}`;
    }
  }

  /** `full` false reads only the polled lists (`/approvals`, `/tasks`); feed events and `start` read everything. */
  async refresh(full = true): Promise<void> {
    const epoch = this.epoch;
    // A row that is not an object fails the whole read.
    const list = <T>(key: string) => (b: Json) => (Array.isArray(b[key])
      && (b[key] as unknown[]).every((row) => row !== null && typeof row === 'object' && !Array.isArray(row)) ? b[key] as T[] : undefined);
    // True when the read numbered `n` is the newest of `part` to end well.
    const newest = (part: Part, n: number) => {
      if (n < (this.applied.get(part) ?? 0)) return false;
      this.applied.set(part, n);
      return true;
    };
    let n = ++this.reads;
    const approvals = await this.read('/approvals', list<Approval>('approvals'), true);
    if (epoch !== this.epoch) return;
    if (approvals !== 'failed' && newest('approvals', n)) this.syncApprovals(approvals === 'absent' ? [] : approvals);
    n = ++this.reads;
    const coding = await this.read('/tasks', list<CodingTask>('tasks'));
    if (epoch !== this.epoch) return;
    if (coding !== 'failed' && newest('coding', n)) this.syncCoding(coding === 'absent' ? [] : coding);
    if (full) {
      n = ++this.reads;
      const questions = await this.read('/agent/interactions', list<Interaction>('requests'));
      if (epoch !== this.epoch) return;
      if (questions !== 'failed' && newest('questions', n)) this.syncQuestions(questions === 'absent' ? [] : questions);
      n = ++this.reads;
      const tasks = await this.readTasks();
      if (epoch !== this.epoch) return;
      if (tasks !== 'failed' && newest('deliveries', n)) this.syncDeliveries(tasks === 'absent' ? [] : tasks);
      n = ++this.reads;
      const commitments = await this.read('/commitments?state=armed&state=triggered&state=fulfilled&state=cancelled',
        list<Commitment>('commitments'));
      if (epoch !== this.epoch) return;
      if (commitments !== 'failed' && newest('reminders', n)) {
        const rows = commitments === 'absent' ? [] : commitments;
        const retry = Object.fromEntries(this.unseen);
        this.unseen.clear();
        this.see(retry);
        this.syncReminders(rows);
        this.settleDue(rows);
      }
    }
    this.sweep();
  }

  private syncApprovals(list: Approval[]): void {
    const now = this.clock();
    const added = this.sync('approvals', list.map((a) => ({ id: a.request_id, key: String(a.generation),
      record: { kind: 'approval', approval: a, fetchedAt: now }, card: approvalCard(a, now), at: approvalSince(a, now), title: titleOf(a) })));
    if (added.length > 0 && this.options.notify().modes.waiting === 'sound') this.options.playSound();
  }

  private syncQuestions(list: Interaction[]): void {
    const now = this.clock();
    this.sync('questions', list.filter((q) => q.state === 'pending').map((q) => ({ id: q.request_id, key: String(q.revision),
      record: { kind: 'question', question: q }, card: questionCard(q, now), at: ms(q.created_at ?? 0), title: questionsOf(q)[0]?.question ?? '' })));
  }

  private syncDeliveries(rows: TaskRow[]): void {
    const fresh: Fresh[] = [];
    for (let row of rows) {
      let d = row.delivery;
      if (isHidden(row) || !d || isDecided(d)) continue;
      const reviewId = `r-${d.delivery_id}`, doneId = `d-${d.delivery_id}`;
      // A presented receipt already gave a newer revision than this read.
      const known = deliveryOf((this.entries.get(reviewId) ?? this.entries.get(doneId))?.record);
      if (known && known.generation === d.generation && known.revision > d.revision) {
        d = known;
        row = { ...row, delivery: known };
      }
      const key = `${d.delivery_id}#${d.revision}#${d.generation}`, title = deliveryTitle(row, d);
      if (isDecidable(row)) {
        fresh.push({ id: reviewId, key, record: { kind: 'review', row, delivery: d }, card: reviewCard(row, d),
          at: ms(d.presented_at ?? d.produced_at ?? 0), title: `${title} v${d.delivery_version ?? 1}` });
      } else if (!this.retired.has(d.delivery_id) && (d.state === 'produced' || this.entries.has(doneId))) {
        // Only a delivery not yet shown anywhere opens a card; one already up stays for its lifetime.
        const taskId = d.canonical_task_id ?? row.canonical_task_id;
        const id = d.delivery_id;
        if (!this.entries.has(doneId)
          && this.sendAway(doneId, 'done', title, mainRoute('/overview', [['sel', taskId], ['focus', `task-${taskId}`]]), null,
            () => this.retired.add(id))) continue;
        fresh.push({ id: doneId, key, record: { kind: 'delivery', row, delivery: d }, card: deliveryCard(row, d), at: ms(d.produced_at ?? 0), title });
      }
    }
    this.sync('deliveries', fresh);
    this.presentShown();
  }

  private syncCoding(list: CodingTask[]): void {
    this.sync('coding', list.filter((t) => t.state === 'needs_review' && t.target !== 'character').map((t) => ({ id: `c-${t.task_id}`,
      key: String(t.updated_at ?? 0), record: { kind: 'codingReview', task: t }, card: codingCard(t), at: ms(t.updated_at ?? 0), title: t.title ?? '' })));
  }

  private syncReminders(list: Commitment[]): void {
    this.sync('reminders', list.filter((c) => c.state === 'triggered'
      // A due announcement's card already stands for its commitment.
      && ![...this.entries.values()].some((e) => e.part === 'announce' && occurrences(e.card.commitment_revisions)[c.id] === c.revision)
      && (this.entries.has(`rem-${c.id}`) || !this.sendAway(`rem-${c.id}`, 'reminder', c.text, REMINDERS_PATH, c)))
      .map((c) => ({ id: `rem-${c.id}`, key: String(c.revision), record: { kind: 'reminder', commitment: c },
        card: { id: `rem-${c.id}`, kind: 'notice', variant: 'reminder', title: c.text, commitment_id: c.id, commitment_revisions: { [c.id]: c.revision } }, at: ms(c.due_at ?? 0),
        title: `${i18n.t('appCommon:stack.reminder')} · ${c.text}` })));
  }

  /** Each due card whose commitments are all handled or gone from `rows` leaves for history; one naming none stays. */
  private settleDue(rows: Commitment[]): void {
    const open = new Set(rows.filter((c) => c.handled_at == null).map((c) => c.id));
    const now = this.clock();
    for (const x of [...this.order]) {
      const e = this.entries.get(x);
      if (e?.part !== 'announce') continue;
      const ids = [e.card.commitment_id, ...Object.keys(occurrences(e.card.commitment_revisions))]
        .filter((id): id is string => typeof id === 'string');
      if (ids.length > 0 && !ids.some((id) => open.has(id))) this.toHistory(x, now);
    }
  }

  /** While she is hidden or a fullscreen app is in front, a new delivery or reminder card goes to a system notification
   *  instead, posted once per id; a click on it opens main window route `path`. True when it stays off the stack. `shown`
   *  runs once the system added it, or at once when nothing is posted; one the system did not add reads everything again,
   *  and the id takes its card. */
  private sendAway(id: string, kind: AnnounceKind, text: string, path: string, commitment: Commitment | null = null,
    shown: () => void = () => {}): boolean {
    const settings = this.options.notify(), hidden = this.options.avatarHidden(), fullscreen = this.options.frontFullscreen();
    const revision = commitment?.revision ?? 0;
    if (!settings.systemNotifications || !(hidden || fullscreen) || this.unposted.get(id) === revision) return false;
    if (this.sentAway.get(id) !== revision) {
      this.sentAway.set(id, revision);
      this.awayPaths.set(id, path);
      const mode = settings.modes[kind] ?? 'silent';
      if (mode === 'silent' || !this.options.notifier) shown();
      else {
        this.post({ id, kind, text, sound: mode === 'sound', sessionId: null, traceId: null, commitmentId: commitment?.id ?? null },
          commitment ? { [commitment.id]: commitment.revision } : {},
          (added) => {
            if (added) return shown();
            if (this.sentAway.get(id) !== revision) return;
            this.sentAway.delete(id);
            this.unposted.set(id, revision);
            this.requestRefresh();
          });
      }
    }
    return true;
  }

  /** Posts `note`; once the system added it, tells agentd that it showed each of `due`. `done` hears whether it did. */
  private post(note: SystemNote, due: Occurrences, done: (added: boolean) => void = () => {}): void {
    const notifier = this.options.notifier;
    if (!notifier) return;
    void notifier.post(note).catch(() => false).then((added) => {
      if (added) this.see(due);
      done(added);
    });
  }

  private see(due: Occurrences): void {
    for (const [id, revision] of Object.entries(due)) {
      const s = segment(id);
      if (s === null) continue;
      const retry = () => this.unseen.set(id, Math.max(this.unseen.get(id) ?? 0, revision));
      void this.options.request('POST', `/commitments/${s}/seen`, { revision }).then(
        ({ status }) => { if (status >= 500 || status === 0) retry(); },
        retry,
      );
    }
  }

  /** Returns the ids that were not on the stack before. */
  private sync(part: Part, fresh: Fresh[]): string[] {
    const now = this.clock();
    const added: string[] = [];
    for (const f of fresh) {
      const until = part === 'deliveries' && !waits(f.record) ? now + DELIVERY_LIFE_MS : null;
      const e = this.entries.get(f.id);
      if (e) {
        if (e.key === f.key) continue;
        Object.assign(e, { key: f.key, record: f.record, card: f.card, at: f.at, title: f.title, live: true, receipt: null, outcome: null,
          decided: false, until });
      } else {
        const entry = this.entry(f.record, f.card, f.at, f.title, part, f.key);
        entry.until = until;
        this.entries.set(f.id, entry);
        this.order.push(f.id);
        added.push(f.id);
      }
    }
    const ids = new Set(fresh.map((f) => f.id));
    for (const id of [...this.order]) {
      const e = this.entries.get(id);
      if (!ids.has(id) && e?.part === part && e.live) this.vanish(id, now, false);
    }
    return added;
  }

  private entry(record: Record_, card: Json, at: number, title: string, part: Part, key: string): Entry {
    return { record, card, at, title, part, key, live: true, collapsed: false, receipt: null, outcome: null, decided: false, until: null };
  }

  /** Presented receipts for the delivery cards on the stack, once a page is subscribed to show them. */
  private presentShown(): void {
    if (this.subscribers.size === 0) return;
    for (const id of this.order) {
      const e = this.entries.get(id);
      if (e?.live && (e.record.kind === 'review' || e.record.kind === 'delivery')) this.present(e.record.row, e.record.delivery);
    }
  }

  /** Sends the presented receipt once per revision for a delivery still just produced; its reply is the record then. */
  private present(row: TaskRow, d: Delivery): void {
    const id = segment(d.delivery_id);
    if (d.state !== 'produced' || d.presented_at != null || id === null) return;
    if (this.presented.has(`${d.delivery_id}#${d.revision}`)) return;
    this.presented.add(`${d.delivery_id}#${d.revision}`);
    const epoch = this.epoch;
    void (async () => {
      let reply: { status: number; body: string };
      try {
        reply = await this.options.request('POST', `/agent/deliveries/${id}/presented`, { expected_revision: d.revision, generation: d.generation });
      } catch {
        return;
      }
      const delivery = reply.status >= 200 && reply.status < 300 ? parse<{ delivery?: Delivery }>(reply.body)?.delivery : undefined;
      if (typeof delivery?.delivery_id !== 'string' || epoch !== this.epoch) return;
      this.presented.add(`${delivery.delivery_id}#${delivery.revision}`);
      this.replace({ ...row, delivery }, delivery);
    })();
  }

  private replace(row: TaskRow, d: Delivery): void {
    for (const id of [`r-${d.delivery_id}`, `d-${d.delivery_id}`]) {
      const e = this.entries.get(id);
      const known = deliveryOf(e?.record);
      if (!e?.live || !known || known.generation !== d.generation || known.revision >= d.revision) continue;
      if (e.record.kind === 'review') Object.assign(e, { record: { kind: 'review', row, delivery: d }, card: reviewCard(row, d) });
      else Object.assign(e, { record: { kind: 'delivery', row, delivery: d }, card: deliveryCard(row, d) });
      e.key = `${d.delivery_id}#${d.revision}#${d.generation}`;
    }
    this.publish();
  }

  /** Feed `announce` data. A `reminder_*` is a reminder (`reminder_due` the card that snoozes or completes its commitment,
   *  silent while quiet), the P1 `focus_done` recap a done notice, else P1 is an error card, a terminal one a done notice,
   *  the P2 `usage_near_cap` a usage notice notified as a brief one, the rest brief notices. Returns true when a card or a
   *  system notification shows it, or its kind is set to 不提示; the same `seq` again returns the first answer. */
  announce(data: string): boolean {
    const a = parse<Announce>(data);
    if (!a || typeof a.seq !== 'number' || typeof a.level !== 'string' || typeof a.headline !== 'string') return false;
    const known = this.announced.get(a.seq);
    if (known !== undefined) return known;
    const handled = this.place(a);
    this.announced.set(a.seq, handled);
    if (this.announced.size > ANNOUNCED_KEEP) this.announced.delete(this.announced.keys().next().value!);
    this.publish();
    return handled;
  }

  private place(a: Announce): boolean {
    const id = `announce-${a.seq}`, terminal = a.state === 'terminal';
    const reminder = a.kind?.startsWith('reminder_') === true;
    const kind: AnnounceKind = reminder ? 'reminder' : a.kind === 'focus_done' ? 'done' : a.level === 'P1' ? 'error' : terminal ? 'done' : 'brief';
    const slot = a.session_id ?? a.project ?? a.kind ?? '';
    if (terminal) {
      const gone = this.progress.get(slot) ?? [];
      for (const old of gone) {
        if (this.entries.delete(old)) this.order = this.order.filter((x) => x !== old);
      }
      this.progress.delete(slot);
      const withdrawn = this.notified.filter((x) => gone.includes(x));
      this.notified = this.notified.filter((x) => !withdrawn.includes(x));
      this.options.notifier?.withdraw(withdrawn);
    } else if (kind === 'brief' && a.kind !== 'usage_near_cap') {
      this.progress.set(slot, [...(this.progress.get(slot) ?? []), id]);
    }
    const settings = this.options.notify();
    // SystemNotifier.deliver: a silent reminder never sounds.
    const mode = reminder && a.silent === true && settings.modes[kind] === 'sound' ? 'card' : settings.modes[kind] ?? 'silent';
    const due = a.kind === 'reminder_due' ? occurrences(a.commitment_revisions) : {};
    const ids = Object.keys(due);
    if (mode === 'silent') return true;
    // 简报 never becomes a system notification.
    const system = (settings.systemNotifications ?? false) && kind !== 'brief';
    if (system && (this.options.avatarHidden() || this.options.frontFullscreen())) {
      this.notified.push(id);
      if (reminder) this.awayPaths.set(id, REMINDERS_PATH);
      this.post({ id, kind, text: a.headline, sound: mode === 'sound', sessionId: a.session_id ?? null, traceId: a.trace_id ?? null,
        commitmentId: reminder ? a.origin ?? null : null }, due, (added) => {
        if (added || ids.length === 0) return;
        // Still due: each takes its listed card, which waits for her.
        for (const [c, revision] of Object.entries(due)) this.unposted.set(`rem-${c}`, revision);
        this.requestRefresh();
      });
      return true;
    }
    // There is no card spot next to her while she is hidden.
    if (this.options.avatarHidden()) return false;
    const now = this.clock();
    let card: Json;
    let until: number | null = null;
    if (kind === 'error') {
      card = { id, kind: 'error', task_id: a.session_id ?? '', title: a.headline, reason: a.detail ?? '' };
    } else if (kind === 'done') {
      card = { id, kind: 'notice', variant: 'done', title: a.headline };
      // Outside a reminder `origin` is the dispatch's ledger task; the page opens it from the card.
      if (a.origin != null) card.task_id = `task:${a.origin}`;
      until = now + DONE_LIFE_MS;
    } else if (kind === 'reminder' && a.kind === 'reminder_due') {
      card = { id, kind: 'notice', variant: 'reminder', title: a.headline };
      if (a.origin != null) card.commitment_id = a.origin;
      card.commitment_revisions = due;
      // A merged card replaces only the listed firings it actually covers.
      for (const c of ids) {
        const listed = `rem-${c}`;
        if (this.entries.get(listed)?.key !== String(due[c])) continue;
        this.entries.delete(listed);
        this.order = this.order.filter((x) => x !== listed);
      }
    } else if (a.kind === 'usage_near_cap') {
      card = { id, kind: 'notice', variant: 'usage', title: a.headline };
      until = now + BRIEF_LIFE_MS;
    } else {
      card = { id, kind: 'notice', variant: 'brief', title: a.headline };
      until = now + BRIEF_LIFE_MS;
    }
    if (kind !== 'error' && a.detail != null) card.body = a.detail;
    const entry = this.entry({ kind: 'notice' }, card, now, a.headline, 'announce', id);
    entry.until = until;
    if (!this.entries.has(id)) this.order.push(id);
    this.entries.set(id, entry);
    if (mode === 'sound') this.options.playSound();
    return true;
  }

  /** 去处理: pushes the cards once more with `"tab": "now"`, so the page leaves 历史 for the cards. */
  focusNow(): void {
    if (this.offline || !this.loaded) return;
    const event: StreamEvent = { event: 'stack.cards', id: null, data: JSON.stringify({ ...this.snapshot(), tab: 'now' }) };
    for (const s of this.subscribers.values()) s(event);
  }

  /** The main window route a click on a delivery or reminder notification this source posted opens; null for any other id. */
  notificationPath(id: string): string | null { return this.awayPaths.get(id) ?? null; }

  entryOf(id: string): Readonly<Entry> | undefined { return this.entries.get(id); }

  /** Exercises the real desktop approval card. Its decision is kept in this stack. */
  showTestApproval(): boolean {
    if (this.offline || this.options.avatarHidden() || this.options.frontFullscreen()) return false;
    const now = this.clock();
    const a: Approval = {
      request_id: TEST_APPROVAL_ID, generation: now, display_session: null, source: 'agentd', session_id: null, tool_name: i18n.t('appCommon:stack.testApproval.tool'),
      tool_summary: i18n.t('appCommon:stack.testApproval.summary'), kind: 'tool', content_preview: i18n.t('appCommon:stack.testApproval.preview'), cwd: null, danger_rule: null,
      status: 'pending', dispatch: null, summary_truncated: false, dangerous: false, summary_length: null, options: ['allow', 'deny'],
      session_scope: null, window_s: 55, seconds_left: 55,
    };
    if (!this.entries.has(TEST_APPROVAL_ID)) this.order.push(TEST_APPROVAL_ID);
    const entry = this.entry({ kind: 'approval', approval: a, fetchedAt: now }, approvalCard(a, now), now, titleOf(a), 'native', String(now));
    entry.until = now + 55_000;
    this.entries.set(TEST_APPROVAL_ID, entry);
    if (this.options.notify().modes.waiting === 'sound') this.options.playSound();
    this.publish();
    this.focusNow();
    return true;
  }

  /** P2 avatar loading: loading and recovering follow the host, failed waits for 重新启动 or 关闭, hidden takes it away. */
  setAvatarLoading(state: AvatarLoading): void {
    const id = AVATAR_LOADING_ID;
    if (state.kind === 'hidden') {
      if (this.entries.has(id)) this.drop(id);
      return;
    }
    const card: Json = { id, kind: 'notice', variant: 'loading' };
    if (state.kind === 'loading') Object.assign(card, { phase: 'loading', title: state.title, character: state.character });
    else if (state.kind === 'recovering') {
      Object.assign(card, { phase: 'recovering', title: i18n.t('appCommon:stack.recovering'), character: state.character, retry_at: this.clock() + state.seconds * 1000 });
    } else {
      Object.assign(card, { phase: 'failed', title: state.message, ...(state.code !== undefined && { code: state.code }),
        ...(state.detail !== undefined && { detail: state.detail }) });
    }
    this.put(id, { kind: 'notice' }, card, card.title as string);
  }

  /** P0 电脑操作 while a session is at work; 收起 only folds it, 停止 is `computerUse.stop`. Any other phase, or null, sends
   *  the card to history. */
  setComputerUse(state: ComputerUsePanelState | null): void {
    const id = COMPUTER_USE_ID, title = state && COMPUTER_USE_TITLES[state.phase];
    if (!state || title === undefined) {
      if (this.entries.has(id)) this.retire(id);
      return;
    }
    // The panel state has no window title.
    const card: Json = { id, kind: 'notice', variant: 'computer', title, phase: state.phase, target_app: state.targetApp, target_title: null,
      action: state.action, scopes: state.scopeChips };
    this.put(id, { kind: 'computerUse' }, card, i18n.t('plugins:computer_use'));
  }

  /** P3 push-to-talk hint. A result stays `VOICE_RESULT_LIFE_MS`; 麦克风被拒, the recognition model's ask and its failed
   *  download stay until the user closes it, 以后再说 or 下载 (`onVoiceDownload`). null ends a recording or download, which then
   *  leaves without history. */
  setVoiceHint(hint: VoiceHint | null): void {
    const id = VOICE_HINT_ID, record = this.entries.get(id)?.record;
    const shown = record?.kind === 'voiceHint' ? record.hint : null;
    if (hint === null) {
      if (shown && (shown.kind === 'listening' || shown.kind === 'downloading')) this.drop(id);
      return;
    }
    if (shown && JSON.stringify(shown) === JSON.stringify(hint)) return;
    const card = voiceCard(hint);
    this.put(id, { kind: 'voiceHint', hint }, card, card.title as string,
      hint.kind === 'sent' || hint.kind === 'discarded' || hint.kind === 'downloaded' ? VOICE_RESULT_LIFE_MS : null);
  }

  /** P3 base model card from agentd's voice state (`voice_state`, `/diag/state` connections.tts): the ask before its
   *  download, which stays until 下载 or 以后再说, its download, or its failure, which stays until 重试 or 关闭. An ask closed
   *  stays away in this run while agentd asks for the same `bytes_total`. Any other state takes it away without history. */
  setVoiceBase(wire: unknown): void {
    const id = VOICE_BASE_ID, card = voiceBaseCard(wire);
    const asked = card?.phase === 'download_ask' ? (wire as { bytes_total?: unknown }).bytes_total : undefined;
    if (card === null || (asked !== undefined && asked === this.baseDeclined)) {
      if (this.entries.has(id)) this.drop(id);
      return;
    }
    this.baseAsked = asked;
    if (JSON.stringify(this.entries.get(id)?.card) === JSON.stringify(card)) return;
    this.put(id, { kind: 'notice' }, card, card.title as string);
  }

  /** P3 屏幕识读 receipt naming the window read; it lasts `LOOK_LIFE_MS`. */
  addLookReceipt(title: string): void {
    this.addNotice(`look-${this.clock()}`, 'look', i18n.t('appCommon:stack.lookReceipt', { title }), {}, LOOK_LIFE_MS);
  }

  /** 交给她: what was dropped on her, as paths, links and text; it stays until an action or 关闭. */
  addDrop(items: HandedItem[], truncated: boolean): void {
    this.addNotice(`drop-${this.clock()}`, 'drop', `${i18n.t('appCommon:stack.drop')} · ${i18n.t('appCommon:stack.dropItems', { count: items.length })}`, { items: dropItems(items), truncated });
  }

  /** A notice the shell raises itself, e.g. after an answer that needs the main window to continue. */
  addNotice(id: string, variant: string, title: string, extra: Json = {}, lifeMs: number | null = null): void {
    const now = this.clock();
    if (!this.entries.has(id)) this.order.push(id);
    const entry = this.entry({ kind: 'notice' }, { ...extra, id, kind: 'notice', variant, title }, now, title, 'native', id);
    entry.until = lifeMs === null ? null : now + lifeMs;
    this.entries.set(id, entry);
    this.publish();
  }

  /** Something the user asked for failed: a brief notice under `id`, `BRIEF_LIFE_MS`. */
  addFailure(id: string, title: string): void {
    this.addNotice(id, 'brief', title, {}, BRIEF_LIFE_MS);
  }

  /** Feed `speech_failed` data: a line she did not voice, shown once per reason in `SPEECH_FAILED_EVERY_MS`. */
  speechFailed(data: string): void {
    const reason = parse<{ reason?: unknown } | null>(data)?.reason;
    const why = speechFailure(reason);
    const now = this.clock(), last = this.speechFailures.get(why);
    if (last !== undefined && now - last < SPEECH_FAILED_EVERY_MS) return;
    this.speechFailures.set(why, now);
    this.addFailure('speech-failed', i18n.t('appCommon:stack.speechFailed', { why }));
  }

  /** Keeps the card's place, arrival time and fold. */
  private put(id: string, record: Record_, card: Json, title: string, lifeMs: number | null = null): void {
    const until = lifeMs === null ? null : this.clock() + lifeMs;
    const e = this.entries.get(id);
    if (e) Object.assign(e, { record, card, title, until });
    else {
      const entry = this.entry(record, card, this.clock(), title, 'native', id);
      entry.until = until;
      this.entries.set(id, entry);
      this.order.push(id);
    }
    this.publish();
  }

  /** Gone without a history row. */
  private drop(id: string): void {
    this.entries.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.publish();
  }

  decideTestApproval(id: string, verdict: string): void {
    const e = this.entries.get(id);
    if (e) e.until = this.clock() + LINGER_MS;
    this.settle(id, verdict === 'allow' ? 'approved' : 'denied', i18n.t(verdict === 'allow' ? 'appCommon:stack.testApproval.approved' : 'appCommon:stack.testApproval.denied'));
  }

  /** This panel's decision went through: the card shows `receipt` and goes to history once agentd drops it. */
  settle(id: string, outcome: string | null, receipt: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    e.decided = true;
    e.receipt = receipt;
    if (outcome !== null && isApproval(e.record)) e.outcome = { kind: outcome, at: this.clock(), text: receipt };
    this.publish();
  }

  /** agentd no longer has this version (404/409): the card shows 已在别处处理 for a moment. */
  markElsewhere(id: string): void {
    if (!this.entries.has(id)) return;
    this.vanish(id, this.clock(), true);
    this.publish();
  }

  /** agentd says the role approval lapsed (400 `approval_expired`): the card shows 已过期 for a moment. */
  markExpired(id: string): void {
    if (!this.entries.has(id)) return;
    this.vanish(id, this.clock(), true, true);
    this.publish();
  }

  /** An error, notice, voice hint or delivery card leaves for history; any other card folds into the page's queue bar, kept
   *  across reads and updates. A reminder only folds: agentd lists it until it is snoozed or done. */
  collapse(id: string): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    if (id === VOICE_BASE_ID && e.card.phase === 'download_ask') this.baseDeclined = this.baseAsked;
    if (e.record.kind === 'notice' || e.record.kind === 'delivery' || e.record.kind === 'voiceHint') this.toHistory(id, this.clock());
    else e.collapsed = true;
    this.publish();
    return true;
  }

  /** The card leaves for history now. */
  retire(id: string): void {
    this.toHistory(id, this.clock());
    this.publish();
  }

  /** `lapsed` says agentd reported the deadline passed, whatever the local clock says. */
  private vanish(id: string, now: number, forced: boolean, lapsed = false): void {
    const e = this.entries.get(id);
    if (!e) return;
    if (e.decided && !forced) return this.toHistory(id, now);
    const r = e.record;
    if (r.kind === 'approval') {
      const deadline = r.fetchedAt + ms(r.approval.seconds_left);
      e.outcome = !forced && deadline <= now ? { kind: 'expired', at: now, text: null } : { kind: 'elsewhere', at: now, text: ELSEWHERE };
      e.receipt = null;
    } else if (r.kind === 'question') {
      const expires = r.question.expires_at ?? 0;
      const expired = lapsed || (!forced && expires > 0 && ms(expires) <= now);
      e.receipt = expired ? EXPIRED : ELSEWHERE;
      if (r.question.kind === 'approval') {
        e.outcome = expired ? { kind: 'expired', at: now, text: null } : { kind: 'elsewhere', at: now, text: ELSEWHERE };
      }
    } else if (r.kind === 'review' || r.kind === 'codingReview') {
      e.receipt = ELSEWHERE;
    } else return this.toHistory(id, now);
    e.live = false;
    e.decided = false;
    e.until = now + LINGER_MS;
  }

  private toHistory(id: string, now: number): void {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (e.record.kind === 'delivery') this.retired.add(e.record.delivery.delivery_id);
    const shown = (e.decided ? e.receipt : null) ?? e.title;
    this.history.unshift({ id: `h-${id}-${now}`, at: now, title: shown, card: this.render(e) });
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
  }

  /** Moves cards whose time is up to history, lets questions past their deadline go (an approval that lapses while its asker
   *  waits sends no event), and pushes when anything changed. */
  sweep(): void {
    const now = this.clock();
    for (const id of [...this.order]) {
      const e = this.entries.get(id);
      if (!e) continue;
      if (e.until !== null && e.until <= now) this.toHistory(id, now);
      else if (e.live && e.record.kind === 'question') {
        const expires = e.record.question.expires_at ?? 0;
        if (expires > 0 && ms(expires) <= now) this.vanish(id, now, false);
      }
    }
    this.publish();
  }

  private armSweep(): void {
    let first = Infinity;
    for (const e of this.entries.values()) if (e.until !== null && e.until < first) first = e.until;
    if (this.sweepTimer !== null) clearTimeout(this.sweepTimer);
    this.sweepTimer = first === Infinity ? null : setTimeout(() => {
      this.sweepTimer = null;
      this.sweep();
    }, Math.max(0, first - this.clock()));
    this.sweepTimer?.unref?.();  // a card's time keeps no process alive
  }

  snapshot(): { now: number; cards: Json[]; history: Json[] } {
    return { now: this.clock(), cards: this.order.flatMap((id) => { const e = this.entries.get(id); return e ? [this.render(e)] : []; }),
      history: this.history };
  }

  private render(e: Entry): Json {
    const card: Json = { ...e.card, at: e.at };
    if (e.collapsed) card.collapsed = true;
    if (e.receipt !== null) card.receipt = e.receipt;
    if (e.outcome) card.outcome = e.outcome.text === null ? { kind: e.outcome.kind, at: e.outcome.at } : { ...e.outcome };
    return card;
  }

  /** While agentd is gone only the cards the shell raised itself are left (`stop` dropped agentd's): they still push, marked
   *  `offline`; with none the offline error stands. */
  private publish(): void {
    this.armSweep();
    this.updateCount();
    if (this.offline && this.order.length === 0) {
      if (this.lastBody === null) return;
      this.lastBody = null;
      const event = this.errorEvent();
      for (const s of this.subscribers.values()) s(event);
      this.onPush([]);
      return;
    }
    const { cards, history } = this.snapshot();
    const body = JSON.stringify({ cards, history, offline: this.offline });
    if (this.lastBody !== null && body === this.lastBody) return;
    if (!this.offline) this.loaded = true;
    this.lastBody = body;
    const event = this.cardsEvent();
    for (const s of this.subscribers.values()) s(event);
    this.onPush(this.order.filter((id) => { const e = this.entries.get(id); return !!e && !isChatCard(e.card); }));
  }

  /** A pending approval, question, review or delivery can trigger the presentation gesture. */
  presents(id: string): boolean {
    const e = this.entries.get(id);
    return !!e && e.live && !e.decided && (waits(e.record) || e.record.kind === 'delivery');
  }

  private updateCount(): void {
    const count = [...this.entries.values()].filter((e) => e.live && !e.decided && waits(e.record)).length;
    if (count === this.pendingCount) return;
    this.pendingCount = count;
    this.onCount(count);
  }

  private cardsEvent(): StreamEvent {
    return { event: 'stack.cards', id: null, data: JSON.stringify(this.offline ? { ...this.snapshot(), offline: true } : this.snapshot()) };
  }

  private errorEvent(): StreamEvent {
    return { event: 'stack.cards', id: null, data: JSON.stringify({ error: { code: 'offline', detail: i18n.t('appCommon:stack.offline') } }) };
  }
}

const GESTURE_MS = 1_500;

/** `stack.decide` and `collapse`. Each request is built from the record of the card
 *  the source last pushed under that id, and only for the generation or revision it showed; the page's own strings never
 *  reach a path. */
export class StackDecisions {
  private readonly inFlight = new Set<string>();
  private readonly source: StackSource;
  private readonly request: AgentdApi['text'];
  private readonly confirm: (text: string) => Promise<boolean>;
  private readonly lastRegionClick: () => number | null;
  private readonly lastKeyActivation: () => number | null;
  private readonly clock: () => number;

  /** `lastRegionClick` is the last mouse down (epoch ms) the panel saw inside an interactive region; `lastKeyActivation`
   *  is the last keyboard activation (Enter/Space) on a stack card; `confirm` is the native dialog asked when there was none. */
  constructor(source: StackSource, request: AgentdApi['text'], confirm: (text: string) => Promise<boolean>, lastRegionClick: () => number | null,
    clock: () => number = Date.now, lastKeyActivation: () => number | null = () => null) {
    this.source = source;
    this.request = request;
    this.confirm = confirm;
    this.lastRegionClick = lastRegionClick;
    this.clock = clock;
    this.lastKeyActivation = lastKeyActivation;
  }

  /** `decision` is protocol.ts `StackDecision` as the page sent it; its `DecideOptions.confirmed` spares no native confirm. */
  async decide(id: string, decision: unknown): Promise<void> {
    const d = decision as Json | null;
    if (!d || typeof d !== 'object' || typeof d.kind !== 'string') throw invalid('a StackDecision');
    const entry = this.source.entryOf(id);
    if (!entry) throw invalid(`no card ${id}`);
    if (!entry.live) throw new BridgeFailure('stale', 'card_gone');
    // A second try would get agentd's 409 and cover this panel's receipt with 已在别处处理.
    if (entry.decided) throw new BridgeFailure('busy', 'decided');
    if (this.inFlight.has(id)) throw new BridgeFailure('busy', id);
    this.inFlight.add(id);
    try {
      const r = entry.record, kind = d.kind;
      if (kind === 'approval' && r.kind === 'approval') await this.approve(id, r.approval, entry.part, d);
      else if (kind === 'answer' && r.kind === 'question') await this.answer(id, r.question, d);
      else if (kind === 'cancel-question' && r.kind === 'question') {
        const expected = d.expected_version;
        if (!Number.isInteger(expected)) throw invalid('expected_version');
        if (expected !== r.question.revision) throw new BridgeFailure('stale', 'interaction_version_changed');
        await this.post(id, `/agent/interactions/${seg(r.question.request_id)}/dismiss`, { expected_version: expected });
        this.source.settle(id, null, '已取消这个请求');
        this.source.requestRefresh();
      } else if ((kind === 'accept' || kind === 'reject') && r.kind === 'review') await this.review(id, r.row, r.delivery, kind === 'accept', d);
      else if ((kind === 'accept' || kind === 'reject') && r.kind === 'codingReview') {
        // The ledger routes take no body. A note has nowhere to go: agentd's `/tasks/:id/continue` takes character tasks only.
        if (d.task_id !== `task:${r.task.task_id}`) throw invalid('not this card\'s task');
        await this.post(id, `/tasks/${seg(r.task.task_id)}/${kind}`, undefined);
        await this.settleReview(id, kind === 'accept', d.note, () => null);
      } else if (kind === 'download' && r.kind === 'voiceHint' && (r.hint.kind === 'downloadAsk' || r.hint.kind === 'downloadFailed')) {
        this.source.onVoiceDownload();
      } else throw invalid(`${kind} does not fit card ${id}`);
    } finally {
      this.inFlight.delete(id);
    }
  }

  private async approve(id: string, a: Approval, part: Part, d: Json): Promise<void> {
    const verdict = d.verdict, generation = d.generation;
    if (typeof verdict !== 'string' || !['allow', 'allow_session', 'deny'].includes(verdict) || !a.options.includes(verdict)
      || !Number.isInteger(generation)) throw invalid('verdict and generation');
    const dispatch = a.kind === 'dispatch';
    if (verdict === 'allow_session' && (a.dangerous || dispatch)) throw invalid('allow_session on a dangerous or dispatch card');
    const mode = d.mode;
    if (mode !== undefined && mode !== null) {
      if (typeof mode !== 'string' || !dispatch) throw invalid('mode on a dispatch card only');
      const modes = a.dispatch?.modes ?? [];
      if (modes.length > 0 && !modes.includes(mode)) throw invalid(`mode ${mode}`);
    }
    if (generation !== a.generation) throw new BridgeFailure('stale', 'generation_changed');
    if (id === TEST_APPROVAL_ID && part === 'native') return this.source.decideTestApproval(id, verdict);
    const question = approvalQuestion(a, verdict, mode);
    if (question !== null) await this.gesture(question, a.dangerous && verdict !== 'deny');
    const body: Json = { decision: verdict, generation: a.generation };
    if (typeof mode === 'string') body.mode = mode;
    await this.post(id, `/approvals/${seg(a.request_id)}/decision`, body);
    const receipt = verdict === 'deny' ? '已拒绝' : verdict === 'allow_session' ? '已批准（本会话同类操作）' : '已批准';
    this.source.settle(id, verdict === 'deny' ? 'denied' : 'approved', receipt);
  }

  /** A recent click or keyboard activation in a region is the user's gesture, anything else asks natively. A `dangerous` call always asks
   *  natively: the page's own two-step (`confirmed`) and a click/keypress come from the renderer and the panel, not from this dialog. */
  private async gesture(message: string, dangerous: boolean): Promise<void> {
    if (!dangerous) {
      const now = this.clock();
      for (const t of [this.lastRegionClick(), this.lastKeyActivation()]) {
        if (t !== null) {
          const age = now - t;
          if (age >= 0 && age <= GESTURE_MS) return;
        }
      }
    }
    if (!(await this.confirm(message))) throw new BridgeFailure('declined', 'native confirmation');
  }

  private async answer(id: string, q: Interaction, d: Json): Promise<void> {
    const expected = d.expected_version, raw = d.answers;
    if (!Number.isInteger(expected) || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('expected_version and answers');
    const answers: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(raw)) {
      // agentd's limits: 1–8 strings per question, each 1–4000 characters after trimming.
      if (!Array.isArray(value) || value.length < 1 || value.length > 8
        || !value.every((s) => typeof s === 'string' && [...s.trim()].length >= 1 && [...s.trim()].length <= 4000)) {
        throw invalid(`answers for ${key}`);
      }
      answers[key] = value as string[];
    }
    const ids = questionsOf(q).map((x) => x.id);
    const keys = Object.keys(answers);
    if (keys.length !== new Set(ids).size || !keys.every((k) => ids.includes(k))) throw invalid('one answer per question');
    const approval = q.kind === 'approval';
    const only = (list: string[], word: string) => list.length === 1 && list[0] === word;
    for (const x of approval ? questionsOf(q) : []) {
      const labels = (x.options ?? []).map((o) => o.label);
      if (!labels.some((label) => only(answers[x.id]!, label))) throw invalid(`one of ${labels.join(' / ')}`);
    }
    if (expected !== q.revision) throw new BridgeFailure('stale', 'interaction_version_changed');
    const refused = Object.entries(answers).some(([key, a]) => verdictOf(q, key, a) === 'deny');
    const question = answerQuestion(q, answers);
    // answerQuestion asks only for a dangerous allow.
    if (question !== null) await this.gesture(question, true);
    const reply = await this.post(id, `/agent/interactions/${seg(q.request_id)}/answer`, { expected_version: expected, answers });
    const session = Object.entries(answers).some(([key, a]) => verdictOf(q, key, a) === 'allow_session');
    const receipt = !approval ? '已回答' : refused ? '已拒绝' : session ? '已允许（本对话）' : '已批准';
    this.source.settle(id, approval ? (refused ? 'denied' : 'approved') : null, receipt);
    this.source.requestRefresh();
    if (parse<Json>(reply)?.resume_required === true) {
      const job = q.data?.job_id;
      this.source.addNotice(`resume-${q.request_id}`, 'resume', i18n.t('appCommon:stack.resumeNotice'), { task_id: job != null ? `job:${job}` : null }, 60_000);
    }
  }

  private async review(id: string, row: TaskRow, delivery: Delivery, accept: boolean, d: Json): Promise<void> {
    const task = d.task_id, deliveryId = d.delivery_id, revision = d.expected_revision, generation = d.generation;
    if (typeof task !== 'string' || typeof deliveryId !== 'string' || !Number.isInteger(revision) || !Number.isInteger(generation)) {
      throw invalid('task_id, delivery_id, expected_revision and generation');
    }
    if (task !== row.canonical_task_id || deliveryId !== delivery.delivery_id) throw invalid('not this card\'s delivery');
    if (revision !== delivery.revision || generation !== delivery.generation) throw new BridgeFailure('stale', 'delivery_version_changed');
    await this.post(id, `/agent/tasks/${seg(row.canonical_task_id)}/${accept ? 'accept' : 'reject'}`,
      { expected_revision: revision, generation, delivery_id: deliveryId });
    await this.settleReview(id, accept, d.note, (note) => {
      // Copied from the 问题与任务 page's resume: a job resumes with the note, a ledger task continues with it.
      if (row.job_id != null) return { path: `/agent/jobs/${seg(row.job_id)}/resume`, body: { text: note, use_current_backend: false } };
      if (row.task_id != null) return { path: `/tasks/${seg(row.task_id)}/continue`, body: { text: note } };
      return null;
    });
  }

  /** `follow` names the route the trimmed note goes to after a reject; null when the task has none. */
  private async settleReview(id: string, accept: boolean, note: unknown, follow: (note: string) => { path: string; body: Json } | null):
    Promise<void> {
    const text = (typeof note === 'string' ? note : '').trim();
    if (accept) return this.source.settle(id, null, i18n.t('appCommon:stack.accepted'));
    this.source.settle(id, null, text === '' ? i18n.t('appCommon:stack.rejected') : i18n.t('appCommon:stack.rejectedNote', { note: text }));
    if (text === '') return;
    const target = follow(text);
    if (target === null) throw new BridgeFailure('partial', 'no_target');
    let reply: { status: number; body: string };
    try {
      reply = await this.request('POST', target.path, target.body);
    } catch {
      throw new BridgeFailure('partial', 'offline');
    }
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('partial', agentdError(reply.status, parse<unknown>(reply.body)).code);
  }

  /** An error, notice or delivery card moves to history; any other card folds, and a reminder stays due in agentd. */
  collapse(id: string): void {
    if (!this.source.collapse(id)) throw invalid(`no card ${id}`);
  }

  /** 404 and 409 mean agentd no longer has this version: the card shows 已在别处处理. */
  private async post(id: string, path: string, body: Json | undefined): Promise<string> {
    let reply: { status: number; body: string };
    try {
      reply = await this.request('POST', path, body);
    } catch (e) {
      throw new BridgeFailure('offline', e instanceof Error ? e.message : String(e));
    }
    if (reply.status >= 200 && reply.status < 300) return reply.body;
    const code = agentdError(reply.status, parse<unknown>(reply.body)).code;
    if (reply.status === 404 || reply.status === 409) {
      this.source.markElsewhere(id);
      throw new BridgeFailure('stale', code);
    }
    // agentd answers a lapsed role approval with 400, not 409.
    if (reply.status === 400 && code === 'approval_expired') {
      this.source.markExpired(id);
      throw new BridgeFailure('stale', code);
    }
    throw new BridgeFailure('failed', code);
  }
}

function seg(value: string): string {
  const s = segment(value);
  if (s === null) throw invalid('an id no route can name');
  return s;
}

const invalid = (detail: string) => new BridgeFailure('invalid_args', detail);
