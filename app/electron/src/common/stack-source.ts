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

interface StackSourceOptions {
  request: AgentdApi['text'];
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  playSound(): void;
  notifier: { post(note: SystemNote): Promise<boolean>; withdraw(ids: string[]): void };
}

interface AgentdCard extends Json {
  id: string;
  kind: string;
  collapsed?: boolean;
  receipt?: string;
  outcome?: unknown;
  presentation: { mode: 'sound' | 'card' | 'silent'; system_note: boolean;
    note?: { kind: AnnounceKind; text: string; session_id: string | null; trace_id: string | null; commitment_id: string | null; task_id?: string } };
}

/** `wire`: agentd's voice state, which builds the card again in another display language. */
type Record_ = { kind: 'notice'; wire?: unknown } | { kind: 'computerUse' } | { kind: 'voiceHint'; hint: VoiceHint };
interface Entry { record: Record_; card: Json; at: number; title: string; collapsed: boolean; until: number | null }

type AvatarLoading =
  | { kind: 'hidden' }
  | { kind: 'loading'; character: string; title: string }
  | { kind: 'recovering'; character: string; seconds: number }
  | { kind: 'failed'; message: string; code?: string; detail?: string };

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
const SPEECH_FAILED_EVERY_MS = 10 * 60_000;
const SPEECH_FAILURES = ['http_401', 'http_503'] as const;
const speechFailure = (reason: unknown) => i18n.t(typeof reason === 'string' && (SPEECH_FAILURES as readonly string[]).includes(reason)
  ? `appCommon:stack.speech.${reason as typeof SPEECH_FAILURES[number]}` : 'appCommon:stack.speech.unreachable');
const REMINDERS_PATH = '/overview?focus=reminders';
const PRESENTS = new Set(['approval', 'question', 'review', 'delivery']);

/** Null for a value no route can name. /sessions matches `own:…` unescaped, so a session id cannot go here. */
export function segment(value: string): string | null {
  if (value === '' || utf8Bytes(value) > 2048) return null;
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeStack(body: unknown): { cards: AgentdCard[]; notes: string[]; pending_count: number } | null {
  const o = body as { cards?: unknown; notes?: unknown; pending_count?: unknown } | null;
  return o && typeof o === 'object' && Array.isArray(o.cards) && Array.isArray(o.notes) && Number.isInteger(o.pending_count)
    ? o as { cards: AgentdCard[]; notes: string[]; pending_count: number } : null;
}

function isChatCard(card: Json): boolean {
  return card.kind === 'notice' && card.variant !== 'computer';
}

export class StackSource implements EventSource {
  pendingCount = 0;
  onCount: (n: number) => void = () => {};
  onPush: (ids: string[]) => void = () => {};
  onVoiceDownload: () => void = () => {};

  private readonly options: StackSourceOptions;
  private entries = new Map<string, Entry>();
  private history: Json[] = [];
  private agentd: AgentdCard[] = [];
  private known = new Set<string>();
  private notified = new Set<string>();
  private notes: string[] = [];
  /** Kept past `stop`, as the notifications are. */
  private awayPaths = new Map<string, string>();
  private baseAsked: unknown;
  private baseDeclined: unknown;
  private readonly subscribers = new Set<(e: StreamEvent) => void>();
  private lastBody: string | null = null;
  private lastAgentd: AgentdCard[] | null = null;
  private offline = true;
  /** Bumped by `stop`: a notification posted before it is not reported after. */
  private epoch = 0;
  /** Bumped by each read and each `stack` event: only the newest read answers. */
  private turn = 0;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private feedCancel: Cancel | null = null;
  private speechFailures = new Map<string, number>();

  constructor(options: StackSourceOptions) {
    this.options = options;
    i18n.on('languageChanged', () => this.relocalize());
  }

  private relocalize(): void {
    for (const e of this.entries.values()) {
      const card = e.record.kind === 'voiceHint' ? voiceCard(e.record.hint)
        : e.record.kind === 'notice' && e.record.wire !== undefined ? voiceBaseCard(e.record.wire) : null;
      if (card) Object.assign(e, { card, title: card.title as string });
    }
    this.publish();
  }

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

  private take(body: unknown): void {
    const view = decodeStack(body);
    if (!view || this.offline) return;
    let sound = false;
    for (const card of view.cards) {
      if (this.known.has(card.id)) continue;
      const { presentation: p } = card;
      if (p.system_note && p.note && (this.options.avatarHidden() || this.options.frontFullscreen())) this.post(card.id, p);
      else if (p.mode === 'sound') sound = true;
    }
    this.known = new Set(view.cards.map((c) => c.id));
    const gone = this.notes.filter((id) => !view.notes.includes(id) && this.notified.delete(id));
    if (gone.length > 0) this.options.notifier.withdraw(gone);
    this.notes = view.notes;
    this.agentd = view.cards;
    if (sound) this.options.playSound();
    this.updateCount(view.pending_count);
    this.publish();
  }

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
    void this.options.notifier.post({ id, kind: note.kind, text: note.text, sound: p.mode === 'sound', sessionId: note.session_id,
      traceId: note.trace_id, commitmentId: note.commitment_id }).catch(() => false).then((posted) => {
      if (epoch === this.epoch) void this.options.request('POST', `/stack/cards/${s}/presented`, { posted }).catch(() => {});
    });
  }

  stop(): void {
    this.feedCancel?.();
    this.feedCancel = null;
    this.epoch += 1;
    this.agentd = [];
    this.known.clear();
    this.options.notifier.withdraw([...this.notified]);
    this.notified.clear();
    this.notes = [];
    this.offline = true;
    this.updateCount(0);
    this.publish();
  }

  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    const s = (e: StreamEvent) => onEvent(e);
    this.subscribers.add(s);
    s(this.event());
    return () => { this.subscribers.delete(s); };
  }

  focusNow(): void {
    if (this.offline) return;
    const event: StreamEvent = { event: 'stack.cards', id: null, data: JSON.stringify({ ...this.native(), tab: 'now' }) };
    for (const s of this.subscribers) s(event);
  }

  notificationPath(id: string): string | null { return this.awayPaths.get(id) ?? null; }

  setAvatarLoading(state: AvatarLoading): void {
    const id = AVATAR_LOADING_ID;
    if (state.kind === 'hidden') {
      if (this.entries.has(id)) this.drop(id);
      return;
    }
    const card: Json = { id, kind: 'notice', variant: 'loading' };
    if (state.kind === 'loading') Object.assign(card, { phase: 'loading', title: state.title, character: state.character });
    else if (state.kind === 'recovering') {
      Object.assign(card, { phase: 'recovering', title: i18n.t('appCommon:stack.recovering'), character: state.character, retry_at: Date.now() + state.seconds * 1000 });
    } else {
      Object.assign(card, { phase: 'failed', title: state.message, ...(state.code !== undefined && { code: state.code }),
        ...(state.detail !== undefined && { detail: state.detail }) });
    }
    this.put(id, { kind: 'notice' }, card, card.title as string);
  }

  setComputerUse(state: ComputerUseActivity | null): void {
    const id = COMPUTER_USE_ID;
    const title = state && (state.phase === 'failed' && !state.active ? undefined : COMPUTER_USE_TITLES[state.phase]);
    if (!state || title === undefined) {
      if (this.entries.has(id) && !state?.active) {
        this.toHistory(id);
        this.publish();
      }
      return;
    }
    const card: Json = { id, kind: 'notice', variant: 'computer', title, phase: state.phase, target_app: state.targetApp, target_title: null,
      action: state.action, scopes: state.scopeChips };
    this.put(id, { kind: 'computerUse' }, card, i18n.t('plugins:computer_use'));
  }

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

  addLookReceipt(title: string): void {
    this.addNotice(`look-${Date.now()}`, 'look', i18n.t('appCommon:stack.lookReceipt', { title }), {}, LOOK_LIFE_MS);
  }

  addDrop(items: HandedItem[], truncated: boolean): void {
    this.addNotice(`drop-${Date.now()}`, 'drop', `${i18n.t('appCommon:stack.drop')} · ${i18n.t('appCommon:stack.dropItems', { count: items.length })}`, { items: dropItems(items), truncated });
  }

  addNotice(id: string, variant: string, title: string, extra: Json = {}, lifeMs: number | null = null): void {
    const now = Date.now();
    this.entries.set(id, { record: { kind: 'notice' }, card: { ...extra, id, kind: 'notice', variant, title }, at: now, title, collapsed: false,
      until: lifeMs === null ? null : now + lifeMs });
    this.publish();
  }

  addFailure(id: string, title: string): void {
    this.addNotice(id, 'brief', title, {}, BRIEF_LIFE_MS);
  }

  speechFailed(data: string): void {
    const reason = (parseJson(data) as { reason?: unknown } | null)?.reason;
    const why = speechFailure(reason);
    const now = Date.now(), last = this.speechFailures.get(why);
    if (last !== undefined && now - last < SPEECH_FAILED_EVERY_MS) return;
    this.speechFailures.set(why, now);
    this.addFailure('speech-failed', i18n.t('appCommon:stack.speechFailed', { why }));
  }

  private put(id: string, record: Record_, card: Json, title: string, lifeMs: number | null = null): void {
    const now = Date.now(), old = this.entries.get(id);
    this.entries.set(id, { record, card, title, at: old?.at ?? now, collapsed: old?.collapsed ?? false, until: lifeMs === null ? null : now + lifeMs });
    this.publish();
  }

  private drop(id: string): void {
    this.entries.delete(id);
    this.publish();
  }

  decide(id: string, decision: unknown): void {
    const d = decision as Json | null;
    if (!d || typeof d !== 'object' || typeof d.kind !== 'string') throw invalid('a StackDecision');
    const r = this.entries.get(id)?.record;
    if (!r) throw invalid(`no card ${id}`);
    if (d.kind === 'download' && r.kind === 'voiceHint' && (r.hint.kind === 'downloadAsk' || r.hint.kind === 'downloadFailed')) this.onVoiceDownload();
    else throw invalid(`${d.kind} does not fit card ${id}`);
  }

  collapse(id: string): void {
    const e = this.entries.get(id);
    if (!e) throw invalid(`no card ${id}`);
    if (id === VOICE_BASE_ID && e.card.phase === 'download_ask') this.baseDeclined = this.baseAsked;
    if (e.record.kind === 'notice' || e.record.kind === 'voiceHint') this.toHistory(id);
    else e.collapsed = true;
    this.publish();
  }

  private toHistory(id: string): void {
    const e = this.entries.get(id)!, now = Date.now();
    this.entries.delete(id);
    this.history.unshift({ id: `h-${id}-${now}`, at: now, title: e.title, card: this.render(e) });
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, { until }] of [...this.entries]) if (until !== null && until <= now) this.toHistory(id);
    this.publish();
  }

  private armSweep(): void {
    let first = Infinity;
    for (const e of this.entries.values()) if (e.until !== null && e.until < first) first = e.until;
    if (this.sweepTimer !== null) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (first === Infinity) return;
    this.sweepTimer = setTimeout(() => this.sweep(), first - Date.now());
    // A card's time keeps no process alive.
    this.sweepTimer.unref();
  }

  snapshot(): { now: number; cards: Json[]; history: Json[] } {
    return { now: Date.now(), cards: [...this.agentd, ...this.native().cards], history: this.history };
  }

  private native(): { now: number; cards: Json[]; history: Json[] } {
    return { now: Date.now(), cards: [...this.entries.values()].map((e) => this.render(e)), history: this.history };
  }

  private render(e: Entry): Json {
    const card: Json = { ...e.card, at: e.at };
    if (e.collapsed) card.collapsed = true;
    return card;
  }

  private publish(): void {
    this.armSweep();
    const body = JSON.stringify(this.offline && this.entries.size === 0 ? null : { ...this.native(), now: 0, offline: this.offline });
    if (body === this.lastBody && this.agentd === this.lastAgentd) return;
    if (body !== this.lastBody) {
      const event = this.event();
      for (const s of this.subscribers) s(event);
    }
    this.lastBody = body;
    this.lastAgentd = this.agentd;
    this.onPush(this.snapshot().cards.filter((c) => !isChatCard(c)).map((c) => c.id as string));
  }

  presents(id: string): boolean {
    const c = this.agentd.find((x) => x.id === id);
    return !!c && PRESENTS.has(c.kind) && c.receipt === undefined && c.outcome === undefined;
  }

  private updateCount(count: number): void {
    if (count === this.pendingCount) return;
    this.pendingCount = count;
    this.onCount(count);
  }

  private event(): StreamEvent {
    if (this.offline && this.entries.size === 0) {
      return { event: 'stack.cards', id: null, data: JSON.stringify({ error: { code: 'offline', detail: i18n.t('appCommon:stack.offline') } }) };
    }
    return { event: 'stack.cards', id: null, data: JSON.stringify({ ...this.native(), ...(this.offline && { offline: true }) }) };
  }
}

const invalid = (detail: string) => new BridgeFailure('invalid_args', detail);
