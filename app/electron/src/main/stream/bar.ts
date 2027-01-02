// The collaboration bar without its window: what it shows, the user's words on their way to agentd, and the microphone.
// While 协作时一直听我说 is on it opens takes by itself, while she speaks only where the system takes her voice out.
import { randomUUID } from 'node:crypto';
import { interruptDone } from './summary.ts';
import { type PanelRequest, RESPONDING_PHASES } from '../../common/capture.ts';
import { i18n } from '../../common/i18n.ts';
import { normalizeTranscript, type Recorder, type StartFailure, type StopFailure, type TakeSink } from '../../common/recorder.ts';
import type { SharedVoicePress } from '../../common/push-to-talk.ts';
import type { AgentdReply } from '../../common/screen-context.ts';
import type { BarAct, BarDoing, BarView } from '../../../../../protocol/ui-bridge/collaboration.mts';
import type { CollaborationState } from '../../../../../protocol/ui-bridge/desktop.mts';

/** How often words due to go out look for a newer check, and for how long. */
const CHECK_MS = 30, CHECK_LIMIT_MS = 2000;
/** The rest of her voice in the room after its last sample was played. */
const VOICE_TAIL_MS = 300;
/** How long the first Esc's hint stays; a second Esc while it shows stops her step, or ends the collaboration when none runs. */
const ESCAPE_AGAIN_MS = 2000;
/** What she is on, which changes under that hint. */
const STEPS: readonly string[] = ['acting', 'yielding', 'responding', ...RESPONDING_PHASES];
const SENT_MS = 1500;
/** A stage that ends sooner is not shown after another. */
const STAGE_MS = 300;
/** How long after the end of a take got lost agentd is told again. */
const END_AGAIN_MS = 2000;
const PRESENCE_MS = 5000;
/** agentd's longest `text`. */
const MAX_TEXT = 2000;
const LEVELS = 12;
/** A recogniser may answer a noise with a mark alone. */
const WORDS = /[\p{L}\p{N}]/u;

/** The bar's words (`appMain:collaboration`) for a take that gave none. */
const REASONS: Record<StartFailure | StopFailure, string> = {
  mic_busy: 'micBusy', no_audio_device: 'noDevice', locale_unsupported: 'languageUnsupported', asr_unavailable: 'asrError', permission_denied: 'micError',
  mic_allowed: 'retryMic', model_missing: 'modelMissing', model_downloading: 'modelDownloading', failed: 'asrError', recognition_failed: 'asrError',
  nothing_heard: 'transcription_failed', cancelled: 'short_audio',
};

export interface BarPorts {
  show(view: BarView): void;
  /** agentd's `POST /live/input` in this session. */
  input(fields: Record<string, unknown>): Promise<AgentdReply>;
  /** Hands the keyboard back to the app in front; false when that could not be seen to work. */
  yieldFocus(): Promise<boolean>;
  /** The bar has the keyboard now. */
  hasKeyboard(): boolean;
  dictation?: { recorder: Recorder; locale(): Promise<string> };
  /** 协作时一直听我说. */
  listensOn(): boolean;
  /** The system's echo canceller covers her voice (only true on the default speaker). */
  echoCancel?(): boolean;
  /** Nothing outside the session, such as a call or the locked screen, keeps the microphone closed; with `since`, by a check no older. */
  mayListen(since?: number): boolean;
  /** Reads now what `mayListen` goes by, not at the next turn. */
  check(): void;
  /** The user ended the collaboration. */
  end(): void;
  restart(): Promise<void>;
  /** Opens the place where the user can allow it. */
  settings(need: Exclude<BarDoing['need'], 'busy' | 'picture' | null>): void;
  after(ms: number, fn: () => void): () => void;
  now(): number;
  log(message: string): void;
}

interface Take {
  id: string;
  sink: TakeSink;
  /** The user pressed for it; the others open by themselves. */
  asked: boolean;
  /** `released`: the user is done, though the microphone still opens. */
  phase: 'opening' | 'released' | 'open' | 'finishing';
  /** agentd knows of it: from the press, or from the first recognised words. */
  begun: boolean;
  /** Words that waited to go out when it began. */
  late: boolean;
  /** Something outside the session closed its microphone: its words never go out by themselves. */
  cut: boolean;
  words: string;
  /** Its words are on their way to agentd; newer ones follow once they arrived. */
  telling: boolean;
  since: number | null;
  levels: number[];
  /** Tells the button or key that holds it that it ended. */
  release?: () => void;
}

export class Bar {
  private readonly o: BarPorts;
  private readonly words = i18n.t('appMain:collaboration', { returnObjects: true }) as Record<string, string>;
  private text = '';
  private rev = 0;
  /** The user wrote part of `text` or held it back: it goes out only when the user sends it. */
  private typed = false;
  /** Part of `text` was heard without a press: it goes out by itself only after a check that she may still listen. */
  private overheard = false;
  /** The cursor is in the field. */
  private inField = false;
  private status: { text: string; tone: BarView['tone'] } = { text: '', tone: '' };
  private fading: (() => void) | null = null;
  /** The status the Esc hint covers; while set, the next Esc stops her step or ends. */
  private escaped: { status: Bar['status']; stops: boolean } | null = null;
  private take: Take | null = null;
  private draft: { id: string; before: string } | null = null;
  /** The user stopped her while this take was in progress. Only a fresh manual send may use the words. */
  private stoppedDraft?: string;
  /** Ends the wait of words due to go out. */
  private waiting: (() => void) | null = null;
  /** `auto` `held`: it goes back into the field if agentd has not got it yet. `next`: what follows them goes out once these are taken, by itself or since the user sent it all.
   *  `rest`: what followed them when the user sent it all. `again`: agentd may have taken it before. */
  private sending: { id: string; field: string; draft?: string; auto?: 'queued' | 'held'; next?: 'auto' | 'asked'; rest: string; again: boolean; held?: boolean } | null = null;
  /** The request whose answer the bar shows. */
  private submitted = '';
  /** The request ended: a late notice of it changes nothing. */
  private finished = false;
  /** The last step told of, by its token. */
  private last = '';
  /** A text agentd may have taken, with which `text` still begins: it goes again under the same id, and what follows it apart. */
  private retry: { id: string; field: string; draft?: string } | null = null;
  private acting: { token: string; escapes: boolean } | null = null;
  private step: BarDoing['step'] = null;
  /** Ends the wait of the next stage. */
  private coming: (() => void) | null = null;
  private need: BarDoing['need'] = null;
  private card: BarView['card'] = null;
  /** A card that came while the user spoke. agentd does not send it again until its phase changes. */
  private parked: [string, PanelRequest] | null = null;
  private muted = false;
  private herVoice = false;
  /** The newest listening take records without what the speakers play. */
  private hearsOverHer = false;
  private tail: (() => void) | null = null;
  private session: Pick<CollaborationState, 'scope' | 'receiving'> & { rest: 'awake' | 'dormant' | 'reconnecting'; paused: boolean };
  /** Times sharing was paused; a text or an approval queued before a pause is never sent. */
  private pauses = 0;
  private ended: BarView['ended'] = null;
  private closed = false;
  private focused = 0;
  private present = -Infinity;
  private chain = Promise.resolve();

  /** `text`: what the user had not sent when the last session ended by itself. */
  constructor(o: BarPorts, scope: CollaborationState['scope'], text = '') {
    this.o = o;
    this.text = text;
    this.typed = text !== '';
    this.session = { scope, receiving: false, rest: 'awake', paused: false };
  }

  /** Opens or closes the microphone as things now stand, then shows it all. */
  draw(): void {
    if (this.closed) return;
    const { dictation } = this.o, { rest, scope, receiving, paused } = this.session;
    const always = !!dictation && this.o.listensOn(), allowed = always && this.o.mayListen();
    const echo = this.o.echoCancel?.() ?? true;
    const may = allowed && !this.muted && !this.ended && !paused && rest === 'awake' && (!this.herVoice || (this.hearsOverHer && echo)) && !this.card;
    // A brief interruption still counts when recognition or the previous request finishes later.
    if (!allowed || this.muted || this.inField || rest !== 'awake') {
      if (this.take?.phase === 'finishing' && !this.take.asked) this.take.cut = true;
      if (this.overheard) {
        if (this.sending?.next === 'auto') this.hold();
        this.holdBack();
      }
      if (this.sending?.auto) this.sending.auto = 'held';
    }
    const own = this.take && !this.take.asked && this.take.phase !== 'finishing' ? this.take : null;
    // What the room says never goes among words the user writes.
    if (may && !this.inField && !this.typed) {
      if (!this.take && !dictation.recorder.recording) void this.open(this.take = this.newTake(false));
    } else if (own?.begun && (may || !allowed)) {
      own.cut ||= !allowed;
      this.finish(own);
    } else if (own) {
      this.drop();
      // After a pause the words before it go out only when the user sends them.
      if (own.late && !this.typed) this.release();
    }
    const { take, acting } = this, said = take?.begun ? take : null;
    this.o.show({
      text: this.text + (said ? this.joined(said.words) : ''), rev: this.rev, status: this.status.text, tone: this.status.tone,
      dot: this.words[this.ended ? this.ended === 'starting' ? 'connecting' : 'notSharing' : rest !== 'awake' ? rest : scope === 'display' ? 'onDisplay' : 'onWindow']!,
      receiving: receiving && !this.ended, sending: !!this.sending && !this.ended,
      take: said && { since: said.since, levels: [...said.levels] },
      mic: !dictation ? 'none' : !always ? 'press' : this.muted ? 'muted' : take?.since != null && take.phase !== 'finishing' ? 'open' : 'waits',
      heard: !!this.draft, stops: !!acting, escapes: !!acting?.escapes, card: this.card, ended: this.ended,
      step: this.step, need: this.need,
      focus: this.focused,
    });
  }

  private set(text: string): void {
    this.text = text;
    this.rev++;
    if (this.retry && !text.startsWith(this.retry.field)) this.retry = null;
    if (text) return;
    this.typed = false;
    this.draft = null;
  }

  /** What `words` add to the field. */
  private joined(words: string): string { return (/[\x21-\x7e]$/.test(this.text) ? ' ' : '') + words; }

  private say(code: string, tone: BarView['tone'] = '', text = code && (this.words[code] ?? this.words.failed!)): void {
    if (this.escaped?.stops && STEPS.includes(code)) {
      this.escaped.status = { text, tone };
      return;
    }
    this.fading?.();
    this.fading = this.escaped = null;
    this.status = { text, tone };
    if (code === 'sent') this.fade(SENT_MS);
  }

  private fade(ms: number): void {
    this.fading = this.o.after(ms, () => {
      this.status = this.escaped?.status ?? { text: '', tone: '' };
      this.fading = this.escaped = null;
      this.draw();
    });
  }

  // What agentd and the session tell.

  state(s: CollaborationState): void {
    const paused = s.phase === 'paused', was = this.session;
    const rest = s.on && (s.phase === 'dormant' || s.phase === 'reconnecting') ? s.phase : 'awake';
    this.session = { scope: s.on ? s.scope : was.scope, receiving: s.receiving, rest, paused };
    if (paused && !was.paused) {
      this.pauses++;
      this.stopWaiting();
      this.hold();
      this.drop();
      this.told('interrupted');
    }
    this.draw();
  }

  notice(code: string, request?: PanelRequest): void {
    if (code === 'connectionError') this.say(code);
    else this.told(code, request);
    this.draw();
  }

  doing({ step, need }: BarDoing): void {
    this.coming?.();
    this.coming = null;
    this.need = need;
    const wait = step && this.step && step.stage !== 'count' && step.stage !== 'user' ? step.since + STAGE_MS - this.o.now() : 0;
    if (wait > 0) {
      this.coming = this.o.after(Math.min(wait, STAGE_MS), () => {
        this.coming = null;
        this.step = step;
        this.draw();
      });
    } else this.step = step;
    this.draw();
  }

  /** `refused`: what the user just asked for was not taken, which changes nothing about what she is doing. */
  private told(code: string, request?: PanelRequest, refused = false): void {
    if (this.ended) return;
    // While the model is connected again "ready" comes too, and she is still at that.
    if (!refused && code !== 'ready' && !STEPS.includes(code)) this.doing({ step: null, need: this.need });
    const speaking = !!this.take?.begun;
    if (code === 'answer') {
      this.acting = null;
      if (request && request.token === this.sending?.id) this.sent('accepted');
      if (speaking || this.card || !request) return;
      if (this.retry && request.token === this.retry.id) {
        const { id, field } = this.retry;
        this.submitted = id;
        this.retry = null;
        this.set(this.text.slice(field.length).trimStart());
        if (this.draft) this.draft.before = '';
      }
      if (request.token !== this.submitted) return;
      this.finished = true;
      return this.say('', 'reply', request.label);
    }
    if (code === 'ready' && !this.card && (speaking || this.finished || (this.draft && !this.acting))) {
      this.parked = this.acting = null;
      return;
    }
    if (code === 'responding' || RESPONDING_PHASES.includes(code)) {
      this.parked = null;
      if (request?.token && request.token !== this.last) {
        this.last = request.token;
        this.finished = false;
      }
      if (speaking || (this.draft && !this.sending) || this.card || this.finished) return;
      this.acting = request?.token ? { token: request.token, escapes: false } : null;
      return this.say(code, 'progress');
    }
    if (code === 'interrupted') this.stopped();
    this.parked = null;
    const works = code === 'acting' || code === 'yielding', asks = code === 'review' && !!request?.label;
    this.finished = !works && !asks && code !== 'ready';
    if (works) this.last = request?.token ?? this.last;
    if (!refused) this.acting = works && request?.token ? { token: request.token, escapes: true } : null;
    if (asks && speaking) {
      this.parked = [code, request];
      return;
    }
    this.card = asks ? { token: request.token, text: request.label } : null;
    if (asks) {
      this.stopWaiting();
      this.inField = false;
    } else if (this.finished && speaking && !refused && !this.take!.cut) this.drop();
    if (this.take?.begun) return;
    if (code === 'ready') this.say(this.submitted && 'sent');
    else this.say(code, '', code === 'acting' && request?.label ? request.label : undefined);
  }

  /** Her voice began or ended, in any window of the app. */
  speaks(on: boolean): void {
    this.tail?.();
    this.tail = null;
    if (on) this.herVoice = true;
    else {
      this.tail = this.o.after(VOICE_TAIL_MS, () => {
        this.herVoice = false;
        this.draw();
      });
    }
    this.draw();
  }

  /** Another take has the microphone. */
  busy(): void {
    this.say('micBusy');
    this.draw();
  }

  focus(): void {
    this.focused++;
    this.draw();
  }

  /** The session or agentd ended by itself: the bar stays, to start another, which gets the words still `unsent`. */
  standby(): void {
    this.ended = 'offer';
    if (this.take?.begun) this.text += this.joined(this.take.words);
    this.drop();
    this.stopWaiting();
    this.draft = null;
    this.inField = false;
    this.card = this.acting = this.parked = null;
    this.say('');
    this.doing({ step: null, need: null });
  }

  get unsent(): string { return this.text; }

  /** The window went. */
  close(): void {
    this.drop();
    this.closed = true;
    for (const stop of [this.fading, this.waiting, this.tail, this.coming]) stop?.();
  }

  // What the user does.

  act(act: BarAct, d: { text?: string; press?: string; token?: string }): void {
    if (this.ended) {
      if (act !== 'restart' || this.ended === 'starting') return;
      this.ended = 'starting';
      this.say('connecting');
      void this.o.restart().finally(() => {
        this.ended = 'offer';
        this.say('');
        this.draw();
      });
      return this.draw();
    }
    if (act === 'touch') this.touch();
    else if (act === 'enter') {
      this.inField = true;
      this.touch();
    } else if (act === 'leave') this.inField = false;
    else if (act === 'edit') this.edit(d.text!);
    else if (act === 'send') this.send();
    else if (act === 'mic') this.toggle();
    else if (act === 'undo') this.undo();
    else if (act === 'stop') this.stop();
    else if (act === 'escape') this.escape();
    else if (act === 'settings') {
      if (this.need && this.need !== 'busy' && this.need !== 'picture') this.o.settings(this.need);
    }
    // The click may have been on the card before this one.
    else if (this.card && this.card.token === d.token) this.decide(act as 'confirm' | 'decline');
    this.draw();
  }

  private touch(): void {
    this.presence();
    this.holdBack();
  }

  /** From now on only the user sends what is in the field. */
  private hold(): void {
    this.typed = this.text !== '';
    if (this.sending) Object.assign(this.sending, { next: undefined, held: true });
  }

  /** Keeps the words due to go out; false when there are none. */
  private holdBack(): boolean {
    if (!this.stopWaiting()) return false;
    this.hold();
    this.say('editDraft');
    return true;
  }

  /** Keeps the session awake; takes no text and starts no turn. */
  private presence(): void {
    if (this.o.now() - this.present < PRESENCE_MS) return;
    this.present = this.o.now();
    void this.o.input({ phase: 'presence' }).catch(() => {});
  }

  private edit(text: string): void {
    this.retry = null;
    this.text = text;
    this.typed = text !== '';
    // Typing can cut the hint short; only an Esc right after a hint seen whole ends.
    if (this.escaped) this.say('', this.escaped.status.tone, this.escaped.status.text);
    if (this.stopWaiting()) this.say('editDraft');
    if (text || !this.draft) return;
    this.post('draft_discard', { draft_id: this.draft.id });
    this.draft = null;
    this.say('');
  }

  /** `text`: the field, or its beginning that the user sent before more was heard, which keeps its own check. */
  private send(automatic = false, text = this.text): void {
    if (text === this.text) this.stopWaiting();
    if (this.sending && this.sending.next !== 'asked') this.sending.next = automatic ? 'auto' : undefined;
    if (this.sending || this.take?.begun || this.card || !this.text.trim()) return;
    this.finished = false;
    this.say('sending', 'progress');
    this.submitted = this.submit(automatic, true, text);
  }

  /** Sends `text` of the field, or only the words in it that agentd may have taken. */
  private submit(automatic: boolean, asked = true, text = this.text): string {
    const { retry } = this, { id, field } = retry ?? { id: randomUUID(), field: text };
    // agentd refuses the draft before the newest one, and any text ends the newest: neither is named any more.
    if (this.draft && ((!automatic && this.draft.id === this.stoppedDraft) || (retry ? this.draft.id !== retry.draft : text !== this.text))) {
      this.post('draft_discard', { draft_id: this.draft.id });
      this.draft = null;
    }
    const draft = this.draft?.id;
    this.retry = null;
    this.sending = { id, field, draft, auto: automatic && this.overheard ? 'queued' : undefined, again: !!retry,
      next: field === this.text ? undefined : automatic || text !== this.text ? 'auto' : 'asked', rest: text.slice(field.length).trimStart() };
    this.post('text', { text: field.trim(), request_id: id, ...(draft && { draft_id: draft }) }, asked);
    return id;
  }

  private sent(how: 'accepted' | 'failed' | 'uncertain'): void {
    const { id, field, draft, auto, next, rest, again, held } = this.sending!, { typed } = this;
    this.sending = null;
    if (how === 'accepted') {
      // What was said meanwhile stays.
      this.typed = typed && (next === 'asked' || !!held);
      this.set(this.text.slice(field.length).trimStart());
      if (this.draft) this.draft.before = '';
      if (this.status.text === this.words.sending) this.say('responding', 'progress');
      if (!this.text) return;
      if (next === 'asked') this.send(false, rest);
      // A check of what was heard since goes on.
      else if (next && !typed && !this.waiting) this.release();
    } else {
      if (how === 'uncertain' || again) this.retry = { id, field, draft };
      if (auto === 'held') this.typed = true;
      this.submitted = '';
      this.say('failed');
    }
  }

  /** The user stopped her, here or elsewhere: what goes out by itself after that would begin another turn. */
  private stopped(): void {
    this.stoppedDraft = this.take?.begun ? this.take.id : this.draft?.id;
    if (this.take?.begun) this.take.cut = true;
    if (this.sending) Object.assign(this.sending, { auto: 'held', next: undefined });
    if (this.stopWaiting() || this.retry) this.typed = true;
  }

  private stop(): void {
    if (!this.acting) return;
    this.stopped();
    this.post('interrupt', { token: this.acting.token });
  }

  private decide(act: 'confirm' | 'decline'): void {
    this.post(act, { token: this.card!.token });
    this.card = null;
    this.say('acting');
  }

  private undo(): void {
    if (this.sending) return;
    this.stopWaiting();
    if (this.take?.begun) this.drop();
    else if (this.draft) {
      const { id, before } = this.draft;
      this.post('draft_discard', { draft_id: id });
      this.draft = null;
      this.set(before);
    }
    this.say('');
  }

  private escape(): void {
    const { escaped } = this;
    if (this.card) this.decide('decline');
    else if (this.holdBack()) return;
    else if (this.take?.begun || this.draft) this.undo();
    else if (escaped && (this.acting || escaped.stops)) {
      this.say('', escaped.status.tone, escaped.status.text);
      this.stop();
    } else if (escaped) this.o.end();
    // Beside typed words the hint has no room: a hint not seen whole never lets the next Esc end.
    else if (this.acting || !this.text) {
      const { status } = this, stops = !!this.acting;
      this.say(stops ? 'escapeAgainStop' : 'escapeAgain');
      this.escaped = { status, stops };
      this.fade(ESCAPE_AGAIN_MS);
    }
  }

  // The microphone.

  /** The microphone button while she keeps listening. */
  private toggle(): void {
    this.touch();
    // Resting, the microphone is closed already: a click wakes the session.
    if (this.session.rest !== 'awake') return;
    this.muted = !this.muted;
    // A take the user pressed for would record on behind a button that says muted.
    if (this.muted && this.take?.phase !== 'finishing') this.drop();
  }

  /** A press of the talk key, 说话 or the bar's own button, whose words go into the field. */
  press(): SharedVoicePress {
    let mine: Take | null = null;
    return (action, release) => {
      if (action === 'start') {
        if (this.closed || this.ended || this.take?.begun || this.sending || this.card) return release?.();
        this.drop();
        mine = this.take = this.newTake(true);
        mine.release = release;
        this.begin(mine);
      } else if (mine && this.take === mine) {
        mine.release = undefined;
        if (action === 'stop') this.finish(mine);
        else this.drop();
      }
      this.draw();
    };
  }

  private newTake(asked: boolean): Take {
    const mine = () => this.take === t;
    const over = (why: StopFailure | 'no_audio_device') => {
      void this.o.dictation!.recorder.cancel(t.sink);
      this.lose(t, why);
    };
    const t: Take = { id: randomUUID(), asked, phase: 'opening', begun: false, late: false, cut: false, words: '', telling: false, since: null, levels: [], sink: {
      echoCancelled: (on) => {
        if (asked || !mine()) return;
        this.hearsOverHer = on;
        this.draw();
      },
      level: (level) => {
        if (!mine() || !t.begun) return;
        t.levels = [...t.levels, level].slice(-LEVELS);
        this.draw();
      },
      partial: (text) => {
        if (!mine() || t.phase === 'finishing') return;
        t.words = normalizeTranscript(text);
        if (this.text.length + t.words.length > MAX_TEXT) {
          this.drop();
          this.say('longDraft');
        } else {
          if (!t.begun && WORDS.test(t.words)) this.begin(t);
          if (t.begun) this.say('partial');
          this.tell(t);
        }
        this.draw();
      },
      silence: (heard) => {
        if (!mine()) return;
        if (heard) this.finish(t);
        else over('nothing_heard');
        this.draw();
      },
      lost: () => {
        if (!mine()) return;
        over('no_audio_device');
        this.draw();
      },
      taken: () => { if (mine()) this.drop(); },
    } };
    return t;
  }

  private begin(t: Take): void {
    t.begun = true;
    t.late = this.stopWaiting();
    this.submitted = this.retry && !this.typed && !this.inField && !this.card ? this.submit(true, t.asked) : '';
    // agentd keeps the newest draft only.
    this.draft = null;
    this.finished = false;
    this.say(t.asked ? 'preparing' : 'listening', t.asked ? 'progress' : '');
    this.post('draft_begin', { draft_id: t.id }, t.asked);
  }

  /** agentd starts on the words before the sentence ends. Words that go out only when the user sends them wait for that. */
  private tell(t: Take): void {
    if (!t.begun || t.telling || t.phase === 'finishing' || !t.words || this.typed || this.inField || this.card || t.cut) return;
    t.telling = true;
    this.post('draft_words', { draft_id: t.id });
  }

  /** Opens `t`'s microphone. */
  private async open(t: Take): Promise<void> {
    const { recorder, locale } = this.o.dictation!;
    const echoCancel = !t.asked && (this.o.echoCancel?.() ?? true);
    const why = await recorder.start(t.sink, { locale, preview: true, echoCancel, yields: !t.asked, wanted: () => t.phase === 'opening' });
    if (this.take !== t) return;
    if (why !== null) this.lose(t, why);
    else {
      const released = t.phase === 'released';
      t.phase = 'open';
      t.since = this.o.now();
      if (released) this.finish(t);
      else if (t.begun) this.say('listening');
    }
    this.draw();
  }

  /** The user is done speaking. */
  private finish(t: Take): void {
    if (t.phase === 'open') void this.hear(t);
    else if (t.phase === 'opening') {
      // The input may be open already while the recogniser loads: what was said so far is heard once it is there.
      t.phase = 'released';
      this.o.dictation!.recorder.pause(true);
    }
  }

  private async hear(t: Take): Promise<void> {
    t.phase = 'finishing';
    if (t.begun) this.say('processing');
    const got = await this.o.dictation!.recorder.stop();
    if (this.take !== t) return;
    const heard = 'text' in got && (t.asked || WORDS.test(got.text)) ? got.text : t.cut ? t.words : '';
    if (!heard) this.lose(t, 'why' in got ? got.why : 'nothing_heard');
    else {
      if (!t.begun) this.begin(t);
      this.keep(t, heard);
    }
    this.draw();
  }

  private keep(t: Take, heard: string): void {
    this.take = null;
    t.release?.();
    const before = this.text, text = before + this.joined(heard);
    if (text.length > MAX_TEXT) {
      this.post('draft_discard', { draft_id: t.id });
      return this.say('longDraft');
    }
    this.set(text);
    this.overheard = !t.asked || (this.overheard && before !== '');
    this.typed ||= t.cut;
    this.draft = { id: t.id, before };
    this.post('draft_ready', { draft_id: t.id });
    this.say('editDraft');
    if (this.showParked() || this.card) return;
    if (this.typed || this.inField || this.session.paused) this.hold();
    else this.release();
  }

  /** Sends the heard words; overheard ones once a check made from now on says that she may still listen. */
  private release(): void {
    if (!this.overheard) return this.send(true);
    const asked = this.o.now();
    this.o.check();
    const due = () => {
      // Holds them back when she may not listen any more.
      this.draw();
      if (!this.waiting) return;
      if (this.o.mayListen(asked)) this.send(true);
      else if (this.o.now() - asked < CHECK_LIMIT_MS) this.waiting = this.o.after(CHECK_MS, due);
      else this.holdBack();
      this.draw();
    };
    this.waiting = this.o.after(0, due);
  }

  private stopWaiting(): boolean {
    const was = this.waiting;
    this.waiting = null;
    was?.();
    return !!was;
  }

  /** `t` gave no words. */
  private lose(t: Take, why: StartFailure | StopFailure): void {
    this.take = null;
    t.release?.();
    if (t.begun) this.post('draft_discard', { draft_id: t.id });
    if (t.begun || t.asked) {
      this.finished = true;
      this.say(t.asked || why !== 'nothing_heard' ? REASONS[why] : '');
    } else if (why === 'recognition_failed') this.say(REASONS[why]);
    else if (why !== 'nothing_heard' && why !== 'mic_allowed' && why !== 'cancelled') {
      // It would fail again at once: the user turns it on again.
      this.muted = true;
      this.say(REASONS[why]);
    }
    if (!this.showParked() && t.late && why === 'nothing_heard') this.release();
  }

  /** Ends the take and its words. */
  private drop(): void {
    const t = this.take;
    if (!t) return;
    this.take = null;
    t.release?.();
    void this.o.dictation!.recorder.cancel(t.sink);
    if (!t.begun) return;
    this.post('draft_discard', { draft_id: t.id });
    this.say('');
    this.showParked();
  }

  private showParked(): boolean {
    const { parked } = this;
    this.parked = null;
    if (parked) this.told(...parked);
    return !!parked;
  }

  // The way to agentd: one at a time, in the order the user acted, but for a stop.

  /** Until agentd knows that a take ended it keeps her silent and the pictures coming. */
  private endAgain(fields: Record<string, unknown>): void {
    this.o.after(END_AGAIN_MS, () => {
      if (this.closed || this.ended) return;
      void this.o.input(fields).then((r) => { if (r.status >= 500) this.endAgain(fields); }, () => this.endAgain(fields));
    });
  }

  /** `asked` false: a take that opened by itself begins, which never takes the keyboard from the user. */
  private post(phase: string, fields: Record<string, unknown>, asked = true): void {
    const failed = () => {
      if (gone()) return;
      this.o.log(phase + ' connection failed');
      if (phase === 'draft_discard' || phase === 'draft_ready') this.endAgain({ ...fields, phase });
      this.refuse(phase, 'connectionError', 'uncertain');
    };
    const pauses = this.pauses, draft = fields.draft_id;
    const gone = () => this.closed || !!this.ended || (phase === 'interrupt' && this.acting?.token !== fields.token) ||
      (phase === 'text' && this.sending?.id !== fields.request_id) || (phase === 'draft_begin' && this.take?.id !== draft && this.draft?.id !== draft);
    // A stop waits for nothing that was sent before it.
    if (phase === 'interrupt') void this.deliver(phase, fields, pauses, asked, gone).catch(failed).then(() => this.draw());
    else this.chain = this.chain.then(() => this.deliver(phase, fields, pauses, asked, gone)).catch(failed).then(() => this.draw());
  }

  private async deliver(phase: string, fields: Record<string, unknown>, pauses: number, asked: boolean, gone: () => boolean): Promise<void> {
    if (phase === 'draft_words') return this.tellNow(fields.draft_id as string);
    const draft = fields.draft_id, begins = phase === 'draft_begin', acts = phase === 'text' || phase === 'confirm';
    if (gone()) return;
    if ((begins || acts) && ((!asked && this.o.hasKeyboard()) || !await this.o.yieldFocus())) {
      this.o.log(phase + ' focus not restored');
    }
    if (gone()) return;
    if (acts && pauses !== this.pauses) return phase === 'text' ? this.sent('failed') : undefined;
    if (phase === 'text' && this.sending?.auto === 'held') {
      this.sent('failed');
      return this.say('editDraft');
    }
    const r = await this.o.input({ ...fields, phase });
    // Also when the session ended meanwhile: what agentd took is not left as unsent.
    if (phase === 'text' && r.status === 200 && this.sending?.id === fields.request_id) {
      if (draft && r.body?.ok === false) { // The user's stop reached agentd before this transcript.
        if (this.draft?.id === draft) this.stoppedDraft = this.draft.id;
        this.sending = null;
        this.submitted = '';
        this.typed = true;
        return this.say('editDraft');
      }
      this.sent('accepted');
    }
    if (r.status >= 500 && (phase === 'draft_discard' || phase === 'draft_ready')) this.endAgain({ ...fields, phase });
    if (gone() || phase === 'draft_discard') return;
    if (phase === 'interrupt' && interruptDone(r)) {
      this.acting = null;
      return;
    }
    this.o.log(phase + ' status=' + r.status);
    if (r.status === 200) {
      if (begins && this.take?.asked && this.take.id === draft) void this.open(this.take);
      return;
    }
    this.refuse(phase, r.status ? String(r.body?.error ?? 'failed') : 'connectionError', r.status > 0 && r.status < 500 ? 'failed' : 'uncertain');
  }

  /** The newest words, not those of the call. A failure costs only the early start. */
  private async tellNow(id: string): Promise<void> {
    const t = this.take;
    if (t?.id !== id || t.phase === 'finishing') return;
    const words = t.words;
    await this.o.input({ phase: 'draft_words', draft_id: id, text: this.text + this.joined(words) }).catch(() => {});
    t.telling = false;
    if (this.take === t && t.words !== words) this.tell(t);
  }

  private refuse(phase: string, code: string, text: 'failed' | 'uncertain'): void {
    if (phase === 'interrupt') return this.say(code);
    if (phase === 'text') this.sent(text);
    else if (phase === 'draft_begin') this.drop();
    this.told(code, undefined, true);
  }
}
