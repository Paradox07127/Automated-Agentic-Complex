import { Backoff } from './agentd.ts';
import { BridgeFailure } from './bridge.ts';
import type { AgentdApi } from './c6.ts';
import { i18n } from './i18n.ts';
import type { Cancel, EventSource, StreamEvent } from './page.ts';
import type { VoiceHint } from './push-to-talk.ts';
import { parseJson, utf8Bytes } from './json.ts';
import type { AnnounceKind, SystemNote } from './notify.ts';
import { type CardHint, dropItems, type HandedItem, mainRoute, sessionsRoute, VOICE_BASE_ID, VOICE_HINT_ID, voiceBaseCard, voiceCard } from './stack-cards.ts';

type Json = Record<string, unknown>;

interface StackSourceOptions {
  request: AgentdApi['text'];
  avatarHidden(): boolean;
  frontFullscreen(): boolean;
  /** The user hid the whole app: its panels show no card. */
  appHidden(): boolean;
  /** She dances or follows a video: her panels show no card. */
  performing(): boolean;
  /** 使用系统通知. */
  systemNotes(): boolean;
  playSound(): void;
  notifier: { post(note: SystemNote): Promise<boolean>; withdraw(ids: string[]): void };
}

interface AgentdCard extends Json {
  id: string;
  kind: string;
  /** The firings a reminder's card tells, each reminder's id and revision; another card may take them over. */
  timed_revisions?: Record<string, number>;
  presentation: { mode: 'sound' | 'card' | 'silent'; system_note: boolean;
    note?: { kind: AnnounceKind; text: string; session_id: string | null; task_id?: string } };
}

/** `wire`: agentd's voice state, which builds the card again in another display language. */
type Record_ = { kind: 'notice'; wire?: unknown } | { kind: 'voiceHint'; hint: CardHint };
interface Entry { record: Record_; card: Json; at: number; until: number | null }

const LOOK_LIFE_MS = 2_000;
const FAILED_LIFE_MS = 30_000;
const VOICE_RESULT_LIFE_MS = 2_500;
/** A voice that fails on and off posts one notification in this time. */
const VOICE_NOTE_EVERY_MS = 10 * 60_000;
/** The cards she hands over; with a failure, agentd's cards that the bubble draws beside its notices. */
const PRESENTS = ['approval', 'question'];
const DRAWN = [...PRESENTS, 'error'];
const firingsOf = (c: AgentdCard): string[] => Object.entries(c.timed_revisions ?? {}).map(([id, revision]) => `${id}-${revision}`);

/** Null for a value no route can name. /sessions matches `own:…` unescaped, so a session id cannot go here. */
function segment(value: string): string | null {
  if (value === '' || utf8Bytes(value) > 2048) return null;
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeStack(body: unknown): { cards: AgentdCard[]; notes: string[] } | null {
  const o = body as { cards?: unknown; notes?: unknown } | null;
  return o && typeof o === 'object' && Array.isArray(o.cards) && Array.isArray(o.notes) ? o as { cards: AgentdCard[]; notes: string[] } : null;
}

export class StackSource implements EventSource {
  onPush: (ids: string[]) => void = () => {};
  onVoiceDownload: () => void = () => {};

  private readonly options: StackSourceOptions;
  private entries = new Map<string, Entry>();
  private agentd: AgentdCard[] = [];
  /** The ids of agentd's cards, and their firings. */
  private known = new Set<string>();
  private notified = new Set<string>();
  /** The one notification of each firing: the card it was posted for, and whether the system took it. by: the last card it tells. */
  private readonly fired = new Map<string, { id: string; posted: Promise<boolean>; by: string }>();
  /** Reminder ids include the firing revision. Only the receipt is retried. */
  private readonly receipts = new Map<string, { timer: ReturnType<typeof setTimeout>; retry(): void }>();
  private notes: string[] = [];
  /** Kept past `stop`, as the notifications are. */
  private awayPaths = new Map<string, string>();
  private baseAsked = '';
  /** The asks for a voice model the user put off, for this run of the app. */
  private readonly baseDeclined = new Set<string>();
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
  /** The card id of the voice that fails; null once the voice works. A card the user closed keeps it, so the failure is told once. */
  private voiceFault: string | null = null;
  private voiceNotedAt = -Infinity;
  /** Numbers the shell's own cards and notifications. */
  private serial = 0;

  constructor(options: StackSourceOptions) {
    this.options = options;
    i18n.on('languageChanged', () => this.relocalize());
  }

  private relocalize(): void {
    for (const e of this.entries.values()) {
      const card = e.record.kind === 'voiceHint' ? voiceCard(e.record.hint)
        : e.record.kind === 'notice' && e.record.wire !== undefined ? voiceBaseCard(e.record.wire) : null;
      if (card) e.card = card;
    }
    this.publish();
  }

  start(feed: EventSource | null): void {
    if (!this.offline) return;
    this.offline = false;
    this.lastBody = null;
    let first = true;
    this.feedCancel = feed?.subscribe((e) => {
      if (first && e.event === 'stream') {
        first = false;
        this.read();
      }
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
      const { presentation: p } = card, firings = firingsOf(card);
      if (p.system_note && p.note && this.covered()) this.post(card);
      else if (PRESENTS.includes(card.kind) && (this.options.appHidden() || this.options.performing()) && this.options.systemNotes()) this.postAsk(card, p.mode === 'sound');
      else if (p.mode === 'sound' && !(firings.length > 0 && firings.every((f) => this.known.has(f)))) sound = true;
    }
    const firings = new Set(view.cards.flatMap(firingsOf));
    this.known = new Set([...view.cards.map((c) => c.id), ...firings]);
    for (const [id, receipt] of this.receipts) {
      clearTimeout(receipt.timer);
      if (this.known.has(id)) receipt.retry();
      else this.receipts.delete(id);
    }
    const open = this.agentd.filter((c) => (PRESENTS.includes(c.kind) || c.variant === 'reminder' && !view.notes.includes(c.id)) && ![c.id, ...firingsOf(c)].some((k) => this.known.has(k)))
      .flatMap((c) => [c.id, ...firingsOf(c).map((f) => this.fired.get(f)?.id ?? c.id)]);
    const gone = [...open, ...this.notes.filter((id) => !view.notes.includes(id))].filter((id) => this.notified.delete(id));
    if (gone.length > 0) this.options.notifier.withdraw(gone);
    for (const [firing, { id, by }] of this.fired) {
      if (firings.has(firing) || view.notes.includes(id) || view.notes.includes(by)) continue;
      this.fired.delete(firing);
      this.settle(id);
    }
    this.notes = view.notes;
    this.agentd = view.cards;
    if (sound) this.options.playSound();
    this.publish();
  }

  /** Takes back the notification `id` once it tells no firing any more. */
  private settle(id: string): void {
    if (![...this.fired.values()].some((t) => t.id === id) && this.notified.delete(id)) this.options.notifier.withdraw([id]);
  }

  /** As a dance or a live follow takes away the cards that were up: notifies of each that waits for the user, once. The card stays in the
   *  stack and shows again afterwards. */
  tellOpen(): void {
    if (!this.options.performing() || !this.options.systemNotes()) return;
    for (const card of this.agentd) {
      if (card.collapsed === true || this.notified.has(card.id)) continue;
      const { mode, system_note, note } = card.presentation;
      if (PRESENTS.includes(card.kind)) this.postAsk(card, false);
      else if (card.variant === 'reminder' && mode !== 'silent' && system_note && note) void this.tell(card, false);
    }
  }

  /** Her panels draw no notice now. */
  private covered(): boolean { return this.options.avatarHidden() || this.options.frontFullscreen() || this.options.performing(); }

  private postAsk({ id, kind }: AgentdCard, sound: boolean): void {
    this.notified.add(id);
    void this.options.notifier.post({ id, kind: 'waiting', text: i18n.t(kind === 'question' ? 'appCommon:notify.question' : 'appCommon:notify.approval'),
      sound, sessionId: null }).catch(() => false).then((posted) => {
      if (!posted && sound) this.options.playSound();
    });
  }

  /** Posts the notification of `card`, once for the same firings; resolves with whether the system took it. */
  private async tell(card: AgentdCard, sound: boolean): Promise<boolean> {
    const { id } = card, note = card.presentation.note!, firings = firingsOf(card);
    const before = new Map(firings.flatMap((f) => { const t = this.fired.get(f); return t ? [[f, t] as const] : []; })), told = [...before.values()];
    for (const t of told) t.by = id;
    if (told.length > 0 && told.length === firings.length) return (await Promise.all(told.map((t) => t.posted))).every(Boolean);
    this.notified.add(id);
    if (note.kind === 'reminder') this.awayPaths.set(id, '/tasks?tab=sched');
    else if (note.task_id !== undefined) this.awayPaths.set(id, sessionsRoute(note.task_id));
    const posted = this.options.notifier.post({ id, kind: note.kind, text: note.text, sound, sessionId: note.session_id }).catch(() => false);
    for (const f of firings) this.fired.set(f, { id, posted, by: id });
    void posted.then((ok) => {
      if (!ok) {
        for (const f of firings.filter((x) => this.fired.get(x)?.posted === posted)) {
          const t = before.get(f);
          if (t) this.fired.set(f, t);
          else this.fired.delete(f);
        }
        for (const t of told) this.settle(t.id);
        return;
      }
      // The new one tells the firings of these too.
      const old = told.map((t) => t.id).filter((x) => x !== id && this.notified.delete(x));
      if (old.length > 0) this.options.notifier.withdraw(old);
    });
    return posted;
  }

  private post(card: AgentdCard): void {
    const { id, presentation: p } = card;
    const s = segment(id);
    if (s === null) return;
    const epoch = this.epoch;
    let failures = 0;
    const report = async (posted: boolean) => {
      if (epoch !== this.epoch) return;
      const status = await this.options.request('POST', `/stack/cards/${s}/presented`, { posted }).then((r) => r.status, () => 0);
      if (status === 200 || status === 404 || epoch !== this.epoch || !this.known.has(id)) return;
      const retry = () => {
        this.receipts.delete(id);
        void report(posted);
      };
      const timer = setTimeout(retry, Backoff.delay(++failures) * 1000);
      timer.unref();
      this.receipts.set(id, { timer, retry });
    };
    if (p.mode === 'silent') return void report(true);
    void this.tell(card, p.mode === 'sound').then(report);
  }

  stop(): void {
    this.feedCancel?.();
    this.feedCancel = null;
    this.epoch += 1;
    for (const receipt of this.receipts.values()) clearTimeout(receipt.timer);
    this.receipts.clear();
    this.agentd = [];
    this.known.clear();
    this.options.notifier.withdraw([...this.notified]);
    this.notified.clear();
    this.fired.clear();
    this.notes = [];
    this.offline = true;
    // The next agentd may run another engine.
    this.clear('speech-failed');
    this.voiceFault = null;
    this.publish();
  }

  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    this.subscribers.add(onEvent);
    onEvent(this.event());
    return () => { this.subscribers.delete(onEvent); };
  }

  notificationPath(id: string): string | null { return this.awayPaths.get(id) ?? null; }

  setVoiceHint(hint: VoiceHint | null): void {
    const id = VOICE_HINT_ID, record = this.entries.get(id)?.record;
    const shown = record?.kind === 'voiceHint' ? record.hint : null;
    if (hint === null) {
      if (shown?.kind === 'listening') this.drop(id);
      return;
    }
    if (hint.kind === 'downloading') {
      if (shown) this.drop(id);
      return;
    }
    if (shown && JSON.stringify(shown) === JSON.stringify(hint)) return;
    this.put(id, { kind: 'voiceHint', hint }, voiceCard(hint),
      hint.kind === 'sent' || hint.kind === 'discarded' || hint.kind === 'downloaded' ? VOICE_RESULT_LIFE_MS : null);
  }

  /** agentd's voice state: the voice model it asks for or loads, and a voice that works again. */
  setVoiceState(wire: unknown): void {
    const { state, reason } = (wire ?? {}) as { state?: unknown; reason?: unknown };
    // `probe:idle`: the engine stopped by itself, which mends nothing.
    if (this.voiceFault !== null && state !== 'unreachable' && reason !== 'probe:idle') {
      const e = this.entries.get(this.voiceFault);
      // Mended at once, it stays as long as another failure's card, to be read.
      if (e) e.until = e.at + FAILED_LIFE_MS;
      this.voiceFault = null;
      this.sweep();
    }
    const id = VOICE_BASE_ID, card = voiceBaseCard(wire);
    const asked = `${String(card?.engine)}:${String((wire as { bytes_total?: unknown } | null)?.bytes_total)}`;
    if (card === null || (card.phase === 'download_ask' && this.baseDeclined.has(asked))) {
      if (this.entries.has(id)) this.drop(id);
      return;
    }
    this.baseAsked = asked;
    if (JSON.stringify(this.entries.get(id)?.card) === JSON.stringify(card)) return;
    this.put(id, { kind: 'notice', wire }, card);
  }

  addLookReceipt(title: string): void {
    this.addNotice(`look-${++this.serial}`, 'look', i18n.t('appCommon:stack.lookReceipt', { title }), {}, LOOK_LIFE_MS);
  }

  addDrop(items: HandedItem[], truncated: boolean): void {
    this.addNotice(`drop-${++this.serial}`, 'drop', `${i18n.t('appCommon:stack.drop')} · ${i18n.t('appCommon:stack.dropItems', { count: items.length })}`, { items: dropItems(items), truncated });
  }

  addNotice(id: string, variant: string, title: string, extra: Json = {}, lifeMs: number | null = null): void {
    this.entries.delete(id);
    this.put(id, { kind: 'notice' }, { ...extra, id, kind: 'notice', variant, title }, lifeMs);
  }

  /** Replaces the last failure of `kind`. A new id each time: the page never shows again a card it put away. */
  addFailure(kind: string, title: string): void {
    this.clear(kind);
    this.publish();
    this.tellFailure(title, () => this.addNotice(`${kind}-${++this.serial}`, 'failed', title, {}, FAILED_LIFE_MS));
  }

  private clear(kind: string): void {
    for (const id of [...this.entries.keys()]) if (id.startsWith(`${kind}-`)) this.entries.delete(id);
  }

  /** Tells a failure by a system notification while her panels would not show it; `draw`s it otherwise, or when the system shows none. */
  tellFailure(text: string, draw: () => void, path?: string): void {
    if (!this.covered() || !this.options.systemNotes()) return draw();
    const id = `failure-${++this.serial}`;
    if (path !== undefined) this.awayPaths.set(id, path);
    void this.options.notifier.post({ id, kind: 'error', text, sound: false, sessionId: null })
      .catch(() => false).then((posted) => { if (!posted) draw(); });
  }

  /** The card stands also while a notification tells the failure: her panels draw it once they show again. */
  speechFailed(data: string): void {
    const fresh = this.voiceFault === null;
    if (fresh) this.clear('speech-failed');
    const id = this.voiceFault ??= `speech-failed-${++this.serial}`;
    // The page has the words for `code`.
    const code = String((parseJson(data) as { reason?: unknown } | null)?.reason);
    if (fresh || this.entries.has(id)) this.put(id, { kind: 'notice' }, { id, kind: 'notice', variant: 'failed', title: '', code });
    if (!fresh || !this.covered() || Date.now() - this.voiceNotedAt < VOICE_NOTE_EVERY_MS) return;
    this.voiceNotedAt = Date.now();
    this.tellFailure(i18n.t('appCommon:stack.speechFailed'), () => {}, mainRoute('/features', [['item', 'tts']]));
  }

  private put(id: string, record: Record_, card: Json, lifeMs: number | null = null): void {
    const now = Date.now();
    this.entries.set(id, { record, card, at: this.entries.get(id)?.at ?? now, until: lifeMs === null ? null : now + lifeMs });
    this.publish();
  }

  private drop(id: string): void {
    this.entries.delete(id);
    this.publish();
  }

  decide(id: string): void {
    const r = this.entries.get(id)?.record;
    if (!r) throw invalid(`no card ${id}`);
    if (r.kind === 'voiceHint' && (r.hint.kind === 'downloadAsk' || r.hint.kind === 'downloadFailed')) this.onVoiceDownload();
    else throw invalid(`card ${id} asks for no download`);
  }

  collapse(id: string): void {
    const e = this.entries.get(id);
    if (!e) throw invalid(`no card ${id}`);
    if (id === VOICE_BASE_ID && e.card.phase === 'download_ask') this.baseDeclined.add(this.baseAsked);
    this.drop(id);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, { until }] of this.entries) if (until !== null && until <= now) this.entries.delete(id);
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

  snapshot(): { now: number; cards: Json[] } {
    return { now: Date.now(), cards: [...this.agentd, ...this.native().cards] };
  }

  private native(): { now: number; cards: Json[] } {
    return { now: Date.now(), cards: [...this.entries.values()].map((e) => ({ ...e.card, at: e.at })) };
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
    this.onPush(this.agentd.filter((c) => DRAWN.includes(c.kind)).map((c) => c.id));
  }

  presents(id: string): boolean {
    return this.agentd.some((c) => c.id === id && PRESENTS.includes(c.kind));
  }

  private event(): StreamEvent {
    if (this.offline && this.entries.size === 0) {
      return { event: 'stack.cards', id: null, data: JSON.stringify({ error: { code: 'offline', detail: i18n.t('appCommon:stack.offline') } }) };
    }
    return { event: 'stack.cards', id: null, data: JSON.stringify({ ...this.native(), ...(this.offline && { offline: true }) }) };
  }
}

const invalid = (detail: string) => new BridgeFailure('invalid_args', detail);
