// One microphone take over the platform helper: the grant, the recognition model, mic.start to mic.stop. 按住说话 and the
// collaboration bar share it, so only one of them records at a time.
import { oneOf } from './json.ts';
import type { HelperPort } from './push-to-talk.ts';

/** The helper tells once of this much silence after speech (mic.start `end_silence_ms`), or of this long without speech
 *  (`no_speech_ms`). */
const END_SILENCE_MS = 800;
const NO_SPEECH_MS = 8000;
/** The same for a take that yields, which another follows. */
const YIELDING_NO_SPEECH_MS = 60_000;

/** The helper's own error codes that the user is told apart. */
const HELPER_CODES = ['mic_busy', 'no_audio_device', 'locale_unsupported', 'asr_unavailable', 'permission_denied'] as const;

/** Why no microphone opened. `mic_allowed`: the grant's prompt was up and now allows the next press; `model_missing`: its
 *  download is offered; `cancelled`: nobody wants the take any more. */
export type StartFailure = typeof HELPER_CODES[number] | 'mic_allowed' | 'model_missing' | 'model_downloading' | 'cancelled' | 'failed';
export type StopFailure = 'recognition_failed' | 'nothing_heard';

export interface TakeSink {
  /** Confirmed by the helper at start and whenever it changes. */
  echoCancelled?(on: boolean): void;
  /** 0–1; the helper sends levels only to a take that draws them. */
  level?(level: number): void;
  /** The settled words and those still changing together, only to a take with `preview`. */
  partial?(text: string): void;
  /** The first speech in the take, at most once; `began`: about when, Unix ms. */
  heard?(began: number): void;
  /** Silence after speech or without any, only to a take that listens on. */
  silence(heard: boolean): void;
  /** The microphone went. */
  lost(): void;
  /** Another take wants the microphone: this one, which `yields`, cancels itself at once. */
  taken?(): void;
}

interface TakeOptions {
  /** Asked only where the recogniser hears one language. */
  locale(): Promise<string>;
  echoCancel?: boolean;
  /** Partial results while the user speaks. */
  preview?: boolean;
  /** Nobody pressed for it: the helper's silence ends it, and any other take has the microphone before it. */
  yields?: boolean;
  /** False once the take was let go before its microphone opened. */
  wanted?(): boolean;
  /** The system asks for the microphone: this take ends, and another may start meanwhile. */
  prompting?(): void;
  /** Everything a take needs is there: `mic.start` goes out once this resolves. */
  opening?(): Promise<void>;
}

export interface SpeechModel { bytes: number | null; source: string }

interface RecorderPorts {
  helper: HelperPort;
  /** The locale of every take, of a recogniser that hears all its languages at once; null hears the one of the take. */
  locale: string | null;
  /** config.json `mic_device`, a C12 `mic.devices` id; empty records the system's default input. */
  device(): string;
  downloading(): boolean;
  /** Asks the user before `locale`'s model is downloaded. */
  offer(locale: string, model: SpeechModel): void;
  /** `recording` changed. */
  changed(): void;
  log(line: string): void;
}

/** `asked`: mic.start went out. */
interface Take { session: string; sink: TakeSink; yields: boolean; opening: AbortController; asked: boolean; open: boolean; said: boolean; echoCancelled?: boolean }

/** Chinese characters and full-width punctuation. */
const CHINESE = '[\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef\\u{20000}-\\u{2ffff}]';
const CHINESE_GAP = new RegExp(`(?<=${CHINESE}) (?=${CHINESE})`, 'gu');

/** Whitespace collapsed, none between Chinese characters, trimmed. */
export const normalizeTranscript = (s: string): string => s.replace(/\p{White_Space}+/gu, ' ').replace(CHINESE_GAP, '').trim();

/** A bar's height as a share of the full height: a log scale over the 50 dB above −50 dBFS. */
const voiceLevel = (rms: number) => (rms > 0 ? Math.min(Math.max((20 * Math.log10(rms) + 50) / 50, 0), 1) : 0);

export class Recorder {
  /** What keeps the take open: the hot key; a button held down, which may be let go to listen on; or nothing, so the helper's
   *  silence ends it. */
  keep: 'key' | 'button' | 'listening' = 'key';
  /** The helper's last `microphone` grant. */
  mic: unknown = null;
  /** The locale whose model the helper said is there. */
  readyLocale: string | null = null;
  private take: Take | null = null;
  private sessions = 0;
  private readonly ports: RecorderPorts;

  constructor(ports: RecorderPorts) {
    this.ports = ports;
  }

  /** From a take's start to its stop. */
  get recording(): boolean { return this.take !== null; }
  /** The user speaks in it, or pressed to. */
  get speaking(): boolean { return this.take !== null && (!this.take.yields || this.take.said); }

  private set(take: Take | null): void {
    this.take = take;
    this.ports.changed();
  }

  /** The helper went: what it said of the grant and the model no longer holds. */
  helperGone(): void {
    this.mic = null;
    this.readyLocale = null;
  }

  event(name: string, data: Record<string, unknown>): void {
    const t = this.take;
    if (t === null || data.session !== t.session) return;
    if (name === 'mic.level') t.sink.level?.(voiceLevel(data.rms as number));
    else if (name === 'mic.echo' && typeof data.echo_cancelled === 'boolean') {
      if (t.open) t.sink.echoCancelled?.(data.echo_cancelled);
      else t.echoCancelled = data.echo_cancelled;
    } else if (name === 'speech.partial') t.sink.partial?.(data.text as string);
    else if (name === 'speech.started') {
      t.said = true;
      t.sink.heard?.((data.began_at as number) * 1000);
    // The first speech may come while the helper's `heard` false is on its way.
    } else if (name === 'mic.silence' && (t.yields || this.keep === 'listening')) t.sink.silence(data.heard as boolean || t.said);
    else if (name === 'mic.lost') t.sink.lost();
  }

  /** Null once the microphone is open. */
  async start(sink: TakeSink, o: TakeOptions): Promise<StartFailure | null> {
    if (this.take?.yields) this.take.sink.taken!();
    if (this.take !== null) return 'mic_busy';
    const t: Take = { session: `take-${++this.sessions}`, sink, yields: o.yields === true, opening: new AbortController(), asked: false, open: false, said: false };
    this.set(t);
    const why = await this.open(t, o);
    if (why !== null) {
      if (this.runs(t)) this.set(null);
      return why;
    }
    if (this.runs(t)) {
      t.open = true;
      t.sink.echoCancelled?.(t.echoCancelled!);
      return null;
    }
    void this.discard(t);
    return 'cancelled';
  }

  private runs(t: Take): boolean { return this.take === t; }

  private async open(t: Take, o: TakeOptions): Promise<StartFailure | null> {
    const gone = () => !this.runs(t) || o.wanted?.() === false;
    const { helper } = this.ports;
    if (this.mic !== 'granted') {
      const grants = await helper.request('permissions.status', { kinds: ['microphone'] });
      if (!this.runs(t)) return 'cancelled';
      if (!grants.ok) return this.failed('permissions.status', grants.error.code);
      this.mic = grants.result.microphone;
      if (this.mic === 'notDetermined') {
        this.set(null);
        o.prompting?.();
        const asked = await helper.request('permissions.request', { kind: 'microphone' });
        if (!asked.ok) return this.failed('permissions.request', asked.error.code);
        this.mic = asked.result.state;
        return this.mic === 'granted' ? 'mic_allowed' : 'permission_denied';
      }
      if (this.mic !== 'granted') return 'permission_denied';
    }
    if (this.ports.downloading()) return 'model_downloading';
    const [locale, inputs] = await Promise.all([this.ports.locale ?? o.locale(), o.opening && helper.request('mic.devices')]);
    if (gone()) return 'cancelled';
    if (this.readyLocale !== locale) {
      const why = await this.model(t, locale);
      if (why !== null) return why;
      if (gone()) return 'cancelled';
    }
    if (inputs?.ok && inputs.result.devices.length === 0) return this.failed('mic.devices', 'no_audio_device');
    await o.opening?.();
    if (gone()) return 'cancelled';
    t.asked = true;
    const device = this.ports.device();
    const reply = await helper.request('mic.start', { session: t.session, locale, ...(t.sink.level && { level_events: true }),
      ...(o.echoCancel && { echo_cancel: true }), ...(o.preview && { live_preview: true }), ...(device && { device }),
      ...((t.yields || this.keep !== 'key') && { end_silence_ms: END_SILENCE_MS, no_speech_ms: t.yields ? YIELDING_NO_SPEECH_MS : NO_SPEECH_MS }) },
    t.opening.signal);
    if (reply.ok) {
      // A mic.echo in the same read as the answer has already reached event().
      t.echoCancelled ??= reply.result.echo_cancelled;
      return null;
    }
    if (reply.error.code !== 'model_missing') return this.failed('mic.start', reply.error.code);
    // The model went after speech.model said ready.
    this.readyLocale = null;
    return await this.model(t, locale) ?? this.failed('mic.start', 'model_missing');
  }

  /** Null when `locale`'s model is there; a missing one is offered. */
  private async model(t: Take, locale: string): Promise<StartFailure | null> {
    const reply = await this.ports.helper.request('speech.model', { locale });
    if (!this.runs(t)) return 'cancelled';
    if (!reply.ok) return this.failed('speech.model', reply.error.code);
    const { state, bytes, source } = reply.result;
    if (state === 'unsupported') return this.failed('speech.model', 'locale_unsupported');
    if (state === 'ready') {
      this.readyLocale = locale;
      return null;
    }
    this.ports.log('VOICE model_missing');
    this.ports.offer(locale, { bytes, source });
    return 'model_missing';
  }

  private failed(op: string, code: string): StartFailure {
    this.ports.log(`VOICE failed ${op} ${code}`);
    if (code === 'permission_denied') this.mic = 'denied';
    return oneOf(HELPER_CODES, code) ? code : 'failed';
  }

  /** `on` keeps what is said from now on out of a take whose microphone still opens: mic.start answers only once the
   *  recogniser is there, seconds after the input opened. */
  pause(on: boolean): void {
    const t = this.take;
    if (t === null || !t.asked || t.open) return;
    void this.ports.helper.request('mic.pause', { session: t.session, on }).then((reply) => {
      if (!reply.ok) this.ports.log(`VOICE failed mic.pause ${reply.error.code}`);
    });
  }

  /** Ends the open take with its words. */
  async stop(): Promise<{ text: string } | { why: StopFailure }> {
    const { session } = this.take!;
    this.set(null);
    const reply = await this.ports.helper.request('mic.stop', { session });
    if (!reply.ok) {
      this.ports.log(`VOICE failed mic.stop ${reply.error.code}`);
      return { why: 'recognition_failed' };
    }
    const text = normalizeTranscript(reply.result.text);
    return text === '' ? { why: 'nothing_heard' } : { text };
  }

  /** Ends `sink`'s take without its words; one still opening closes as soon as it opens. */
  async cancel(sink: TakeSink): Promise<void> {
    const t = this.take;
    if (t?.sink !== sink) return;
    this.set(null);
    if (t.open) await this.discard(t);
    else t.opening.abort();
  }

  private async discard(t: Take): Promise<void> {
    const reply = await this.ports.helper.request('mic.stop', { session: t.session, discard: true });
    if (!reply.ok) this.ports.log(`VOICE failed mic.stop ${reply.error.code}`);
  }
}
