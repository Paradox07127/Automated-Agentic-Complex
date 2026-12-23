// The desktop stack's cards the shell raises itself (avatar loading, computer use, voice hint, 屏幕识读 receipt, drop and
// resume notices), pushed to the pages as `stack.onCards` payloads, with `stack.decide` and `collapse` over them; and what the
// shell does for agentd's cards (`GET /stack` and the feed's `stack`): the menu bar count, the sound, and the system
// notification of a card agentd lets go to one while she is hidden or a fullscreen app is in front, reported back to agentd.
import { BridgeFailure } from './bridge.ts';
import type { AgentdApi } from './c6.ts';
import type { ComputerUseActivity, ComputerUsePhase } from './computer-control.ts';
import { i18n } from './i18n.ts';
import type { Cancel, EventSource, StreamEvent } from './page.ts';
import type { VoiceHint } from './push-to-talk.ts';
import { parseJson, utf8Bytes } from './json.ts';
import type { AnnounceKind, SystemNote } from './notify.ts';
import { dropItems, type HandedItem, sessionsRoute, VOICE_BASE_ID, VOICE_HINT_ID, voiceBaseCard, voiceCard } from './stack-cards.ts';

type Json = Record<string, unknown>;

export interface StackSourceOptions {
  request: AgentdApi['text'];
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  playSound(): void;
  /** Posts and takes back system notifications; `post` resolves true once the system added it. */
  notifier?: { post(note: SystemNote): Promise<boolean>; withdraw(ids: string[]): void };
  /** Epoch ms. */
  clock?(): number;
}

/** One card of agentd's `GET /stack` (stack.json), as far as the shell reads it. */
interface AgentdCard extends Json {
  id: string;
  kind: string;
  collapsed?: boolean;
  receipt?: string;
  outcome?: unknown;
  presentation: { mode: 'sound' | 'card' | 'silent'; system_note: boolean;
    note?: { kind: AnnounceKind; text: string; session_id: string | null; trace_id: string | null; commitment_id: string | null; task_id?: string } };
}

/** What a native card was built from. */
/** The base model card's notice keeps agentd's voice state wire, which builds it again in another display language. */
type Record_ = { kind: 'notice'; wire?: unknown } | { kind: 'computerUse' } | { kind: 'voiceHint'; hint: VoiceHint };
interface Entry { record: Record_; card: Json; at: number; title: string; collapsed: boolean; until: number | null }

/** StackSource.AvatarLoading; `title` is the stage's, e.g. 正在加载角色; a failure's `code` and `detail` where known. */
type AvatarLoading =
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

const AVATAR_LOADING_ID = 'avatar-loading';
const COMPUTER_USE_ID = 'computer-use';
/** ComputerUsePhase.title of the phases that show the computer use card. */
const COMPUTER_USE_TITLES: Partial<Record<ComputerUsePhase, string>> = {
  get observing() { return i18n.t('appCommon:stack.computerUse.observing'); },
  get executing() { return i18n.t('appCommon:stack.computerUse.executing'); },
  get verifying() { return i18n.t('appCommon:stack.computerUse.verifying'); },
  get paused() { return i18n.t('appCommon:stack.computerUse.paused'); },
  get failed() { return i18n.t('appCommon:stack.computerUse.failed'); },
};
const LOOK_LIFE_MS = 2_000;
const HISTORY_LIMIT = 20;
const BRIEF_LIFE_MS = 30_000;
const VOICE_RESULT_LIFE_MS = 2_500;
/** The same speech failure is shown once in this long. */
const SPEECH_FAILED_EVERY_MS = 10 * 60_000;
/** Feed `speech_failed` reasons with words of their own; any other is a failed connection. */
const SPEECH_FAILURES = ['http_401', 'http_503'] as const;
const speechFailure = (reason: unknown) => i18n.t(typeof reason === 'string' && (SPEECH_FAILURES as readonly string[]).includes(reason)
  ? `appCommon:stack.speech.${reason as typeof SPEECH_FAILURES[number]}` : 'appCommon:stack.speech.unreachable');
/** Where a click on a reminder's system notification lands. */
const REMINDERS_PATH = '/overview?focus=reminders';
/** The agentd cards that wait on the user or bring a delivery: they can trigger the presentation gesture. */
const PRESENTS = new Set(['approval', 'question', 'review', 'delivery']);

/** A path segment, `:`, `/`, `?`, `%`, `=` and `+` escaped; null for a value no route can name. `:` matters for ids that
 *  carry one: /sessions matches `own:…` unescaped (web bridge/agentd.ts `seg` keeps it), so a session id cannot go here. */
export function segment(value: string): string | null {
  if (value === '' || utf8Bytes(value) > 2048) return null;
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** agentd's `GET /stack` body or feed `stack` data; null for anything else. */
function decodeStack(body: unknown): { cards: AgentdCard[]; notes: string[]; pending_count: number } | null {
  const o = body as { cards?: unknown; notes?: unknown; pending_count?: unknown } | null;
  return o && typeof o === 'object' && Array.isArray(o.cards) && Array.isArray(o.notes) && Number.isInteger(o.pending_count)
    ? o as { cards: AgentdCard[]; notes: string[]; pending_count: number } : null;
}

/** The chat window shows these, the stack page leaves them out. */
function isChatCard(card: Json): boolean {
  return card.kind === 'notice' && card.variant !== 'computer';
}

export class StackSource implements EventSource {
  pendingCount = 0;
  onCount: (n: number) => void = () => {};
  /** The ids of the stack page's cards (no chat window cards), agentd's and the shell's, on each change; once agentd is gone
   *  only the shell's own. */
  onPush: (ids: string[]) => void = () => {};
  /** 下载 or 重试 on the voice hint's recognition model ask or failed download. */
  onVoiceDownload: () => void = () => {};

  private readonly options: StackSourceOptions;
  private readonly clock: () => number;
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private history: Json[] = [];
  /** agentd's cards as it last sent them, and the ids among them seen before, so each is presented once. */
  private agentd: AgentdCard[] = [];
  private known = new Set<string>();
  /** Notification ids this run posted, and agentd's `notes` last heard: one that leaves them is taken back. */
  private notified = new Set<string>();
  private notes: string[] = [];
  /** What a click on each posted notification opens; kept past `stop`, as the notifications are. */
  private awayPaths = new Map<string, string>();
  /** `bytes_total` of the base model ask the card shows, and of the last one the user closed; for the Breeze ask its
   *  engine and reason. */
  private baseAsked: unknown;
  private baseDeclined: unknown;
  private subscribers = new Map<number, (e: StreamEvent) => void>();
  private lastSubscriber = 0;
  /** The pages' payload last pushed, less its clock, and agentd's cards last pushed with it. */
  private lastBody: string | null = null;
  private lastAgentd: AgentdCard[] | null = null;
  private offline = true;
  /** Bumped by `stop`, so a notification posted before it is not reported after. */
  private epoch = 0;
  /** Bumped by each read sent and each `stack` event: a read answers only while it is the newest. */
  private turn = 0;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private feedCancel: Cancel | null = null;
  /** When each speech failure, in words, last showed. */
  private speechFailures = new Map<string, number>();

  constructor(options: StackSourceOptions) {
    this.options = options;
    this.clock = options.clock ?? Date.now;
    i18n.on('languageChanged', () => this.relocalize());
  }

  /** The voice hint and base model cards on the stack again, in the display language just set. */
  private relocalize(): void {
    for (const e of this.entries.values()) {
      const card = e.record.kind === 'voiceHint' ? voiceCard(e.record.hint)
        : e.record.kind === 'notice' && e.record.wire !== undefined ? voiceBaseCard(e.record.wire) : null;
      if (card) Object.assign(e, { card, title: card.title as string });
    }
    this.publish();
  }

  /** agentd runs: its stack is read now and on each reload of `feed`, whose `stack` events carry it after. */
  start(feed: EventSource | null): void {
    if (!this.offline) return;
    this.offline = false;
    this.lastBody = null;
    this.feedCancel = feed?.subscribe((e) => {
      if (e.event !== 'stack') return;
      this.turn += 1;
      this.take(parseJson(e.data));
    }, () => this.read()) ?? null;
    this.read();
    this.publish();
  }

  private read(): void {
    const mine = ++this.turn;
    void this.options.request('GET', '/stack').then((reply) => {
      if (mine === this.turn && reply.status === 200) this.take(parseJson(reply.body));
    }, () => {});
  }

  /** agentd's stack: a card not seen before sounds by its mode, or goes to a system notification while she is hidden or a
   *  fullscreen app is in front when agentd lets it; a notification agentd no longer lists is taken back. */
  private take(body: unknown): void {
    const view = decodeStack(body);
    if (!view || this.offline) return;
    let sound = false;
    for (const card of view.cards) {
      if (this.known.has(card.id)) continue;
      const { presentation: p } = card;
      if (p.system_note && p.note && this.options.notifier && (this.options.avatarHidden() || this.options.frontFullscreen())) this.post(card.id, p);
      else if (p.mode === 'sound') sound = true;
    }
    this.known = new Set(view.cards.map((c) => c.id));
    const gone = this.notes.filter((id) => !view.notes.includes(id) && this.notified.delete(id));
    if (gone.length > 0) this.options.notifier?.withdraw(gone);
    this.notes = view.notes;
    this.agentd = view.cards;
    if (sound) this.options.playSound();
    this.updateCount(view.pending_count);
    this.publish();
  }

  /** Posts card `id`'s notification and tells agentd whether the system showed it; a silent one leaves with none posted. */
  private post(id: string, p: AgentdCard['presentation']): void {
    const note = p.note!;
    const s = segment(id);
    if (s === null) return;
    if (p.mode === 'silent') {
      void this.options.request('POST', `/stack/cards/${s}/presented`, { posted: true }).catch(() => {});
      return;
    }
    this.notified.add(id);
    if (note.kind === 'reminder' && note.commitment_id !== null) this.awayPaths.set(id, REMINDERS_PATH);
    else if (note.task_id !== undefined) this.awayPaths.set(id, sessionsRoute(note.task_id));
    const epoch = this.epoch;
    void this.options.notifier!.post({ id, kind: note.kind, text: note.text, sound: p.mode === 'sound', sessionId: note.session_id,
      traceId: note.trace_id, commitmentId: note.commitment_id }).catch(() => false).then((posted) => {
      if (epoch === this.epoch) void this.options.request('POST', `/stack/cards/${s}/presented`, { posted }).catch(() => {});
    });
  }

  /** agentd is gone: its cards leave and its notifications are taken back; the shell's own cards stay, and with none of those
   *  the pages get the `offline` error. */
  stop(): void {
    this.feedCancel?.();
    this.feedCancel = null;
    this.epoch += 1;
    this.agentd = [];
    this.known.clear();
    this.options.notifier?.withdraw([...this.notified]);
    this.notified.clear();
    this.notes = [];
    this.offline = true;
    this.updateCount(0);
    this.publish();
  }

  subscribe(onEvent: (e: StreamEvent) => void, _onReload?: () => void): Cancel {
    const id = ++this.lastSubscriber;
    this.subscribers.set(id, onEvent);
    onEvent(this.event());
    return () => { this.subscribers.delete(id); };
  }

  /** 去处理: pushes the cards once more with `"tab": "now"`, so the page leaves 历史 for the cards. */
  focusNow(): void {
    if (this.offline) return;
    const event: StreamEvent = { event: 'stack.cards', id: null, data: JSON.stringify({ ...this.native(), tab: 'now' }) };
    for (const s of this.subscribers.values()) s(event);
  }

  /** The main window route a click on a delivery or reminder notification this source posted opens; null for any other id. */
  notificationPath(id: string): string | null { return this.awayPaths.get(id) ?? null; }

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

  /** P0 电脑操作 while a session is at work; 收起 only folds it, 停止 is `computerUse.stop`. A refusal in a task that is not
   *  over (`active`) is titled 操作未完成, its action what the host said; between its acts it keeps the last one; any other
   *  phase, or null, sends the card to history. */
  setComputerUse(state: ComputerUseActivity | null): void {
    const id = COMPUTER_USE_ID;
    const title = state && (state.phase === 'failed' && !state.active ? undefined : COMPUTER_USE_TITLES[state.phase]);
    if (!state || title === undefined) {
      if (this.entries.has(id) && !state?.active) {
        this.toHistory(id, this.clock());
        this.publish();
      }
      return;
    }
    // The host's state has no window title.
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
    const breeze = card?.engine === 'breeze' ? `breeze:${String((wire as { reason?: unknown }).reason)}` : undefined;
    const asked = card?.phase === 'download_ask' ? breeze ?? (wire as { bytes_total?: unknown }).bytes_total : undefined;
    // A closed Breeze ask comes back only after its reason cleared.
    if (typeof this.baseDeclined === 'string' && asked !== this.baseDeclined) this.baseDeclined = undefined;
    if (card === null || (asked !== undefined && asked === this.baseDeclined)) {
      if (this.entries.has(id)) this.drop(id);
      return;
    }
    this.baseAsked = asked;
    if (JSON.stringify(this.entries.get(id)?.card) === JSON.stringify(card)) return;
    this.put(id, { kind: 'notice', wire }, card, card.title as string);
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
    this.entries.set(id, { record: { kind: 'notice' }, card: { ...extra, id, kind: 'notice', variant, title }, at: now, title, collapsed: false,
      until: lifeMs === null ? null : now + lifeMs });
    this.publish();
  }

  /** Something the user asked for failed: a brief notice under `id`, `BRIEF_LIFE_MS`. */
  addFailure(id: string, title: string): void {
    this.addNotice(id, 'brief', title, {}, BRIEF_LIFE_MS);
  }

  /** Feed `speech_failed` data: a line she did not voice, shown once per reason in `SPEECH_FAILED_EVERY_MS`. */
  speechFailed(data: string): void {
    const reason = (parseJson(data) as { reason?: unknown } | null)?.reason;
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
      this.entries.set(id, { record, card, at: this.clock(), title, collapsed: false, until });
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

  /** `stack.decide` on one of the shell's cards: 下载 or 重试 on the voice hint's recognition model card. */
  decide(id: string, decision: unknown): void {
    const d = decision as Json | null;
    if (!d || typeof d !== 'object' || typeof d.kind !== 'string') throw invalid('a StackDecision');
    const r = this.entries.get(id)?.record;
    if (!r) throw invalid(`no card ${id}`);
    if (d.kind === 'download' && r.kind === 'voiceHint' && (r.hint.kind === 'downloadAsk' || r.hint.kind === 'downloadFailed')) this.onVoiceDownload();
    else throw invalid(`${d.kind} does not fit card ${id}`);
  }

  /** `stack.collapse` on one of the shell's cards: a notice or voice hint leaves for history, the computer use card folds. */
  collapse(id: string): void {
    const e = this.entries.get(id);
    if (!e) throw invalid(`no card ${id}`);
    if (id === VOICE_BASE_ID && e.card.phase === 'download_ask') this.baseDeclined = this.baseAsked;
    if (e.record.kind === 'notice' || e.record.kind === 'voiceHint') this.toHistory(id, this.clock());
    else e.collapsed = true;
    this.publish();
  }

  private toHistory(id: string, now: number): void {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.history.unshift({ id: `h-${id}-${now}`, at: now, title: e.title, card: this.render(e) });
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
  }

  /** Moves cards whose time is up to history and pushes when anything changed. */
  sweep(): void {
    const now = this.clock();
    for (const id of [...this.order]) {
      const until = this.entries.get(id)?.until ?? null;
      if (until !== null && until <= now) this.toHistory(id, now);
    }
    this.publish();
  }

  private armSweep(): void {
    let first = Infinity;
    for (const e of this.entries.values()) if (e.until !== null && e.until < first) first = e.until;
    if (this.sweepTimer !== null) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (first === Infinity) return;
    const timer = setTimeout(() => {
      this.sweepTimer = null;
      this.sweep();
    }, Math.max(0, first - this.clock()));
    timer.unref();  // a card's time keeps no process alive
    this.sweepTimer = timer;
  }

  /** The cards on the stack now, agentd's then the shell's, for the panels; `history` is the shell's. */
  snapshot(): { now: number; cards: Json[]; history: Json[] } {
    return { now: this.clock(), cards: [...this.agentd, ...this.native().cards], history: this.history };
  }

  /** The `stack.onCards` payload: the shell's own cards. */
  private native(): { now: number; cards: Json[]; history: Json[] } {
    return { now: this.clock(), cards: this.order.flatMap((id) => { const e = this.entries.get(id); return e ? [this.render(e)] : []; }),
      history: this.history };
  }

  private render(e: Entry): Json {
    const card: Json = { ...e.card, at: e.at };
    if (e.collapsed) card.collapsed = true;
    return card;
  }

  private publish(): void {
    this.armSweep();
    const body = JSON.stringify(this.offline && this.order.length === 0 ? null : { ...this.native(), now: 0, offline: this.offline });
    if (body === this.lastBody && this.agentd === this.lastAgentd) return;
    if (body !== this.lastBody) {
      const event = this.event();
      for (const s of this.subscribers.values()) s(event);
    }
    this.lastBody = body;
    this.lastAgentd = this.agentd;
    this.onPush(this.snapshot().cards.filter((c) => !isChatCard(c)).map((c) => c.id as string));
  }

  /** A pending approval, question, review or delivery of agentd's can trigger the presentation gesture. */
  presents(id: string): boolean {
    const c = this.agentd.find((x) => x.id === id);
    return !!c && PRESENTS.has(c.kind) && c.receipt === undefined && c.outcome === undefined;
  }

  private updateCount(count: number): void {
    if (count === this.pendingCount) return;
    this.pendingCount = count;
    this.onCount(count);
  }

  /** While agentd is gone only the cards the shell raised itself are left: they still push, marked `offline`; with none the
   *  offline error stands. */
  private event(): StreamEvent {
    if (this.offline && this.order.length === 0) {
      return { event: 'stack.cards', id: null, data: JSON.stringify({ error: { code: 'offline', detail: i18n.t('appCommon:stack.offline') } }) };
    }
    const { cards, history } = this.native();
    return { event: 'stack.cards', id: null, data: JSON.stringify({ now: this.clock(), cards, history, ...(this.offline && { offline: true }) }) };
  }
}

const invalid = (detail: string) => new BridgeFailure('invalid_args', detail);
