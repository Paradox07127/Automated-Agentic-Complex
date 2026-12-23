// 按住说话 over the platform helper: the helper registers the hot key and
// sends ptt.down and ptt.up, this barges in, reads the microphone grant and whether the recognition model is there (asking
// before speech.fetch downloads it), records with mic.start and mic.stop, keeps the recording hint and hands the transcript
// to agentd's POST /say.
import { MAX_SAY } from '../../../../protocol/ui-bridge/desktop.mts';
import type { AttentionSample } from './attention.ts';
import type { AgentdApi } from './c6.ts';
import { postSay } from './desktop-say.ts';
import { i18n } from './i18n.ts';
import { oneOf } from './json.ts';
import { canonicalHotkey, hotkeyCaps } from './settings.ts';
import { markNow, type TurnMarks } from './turn-marks.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';
import type { HelperOp, HelperResults } from '../main/helper/ops.generated.ts';

export interface HelperError { code: string; message: string; retryable?: boolean }
export type HelperFailure = { ok: false; error: HelperError };
/** A helper reply to op as `HelperSupervisor.request` gives it: its result fits op's in ops.json, checked on arrival. */
export type HelperAnswer<K extends HelperOp> = { ok: true; result: HelperResults[K] } | HelperFailure;
/** The platform helper as its users ask it (`HelperSupervisor.request`). */
export interface HelperPort {
  request<K extends HelperOp>(op: K, params?: Record<string, unknown>, signal?: AbortSignal, watcher?: string): Promise<HelperAnswer<K>>;
}

/** `elapsed` in seconds, `levels` 0–1, newest last. `downloadAsk` is the recognition model's `speech.model` answer: its
 *  size in bytes (null when the system decides it) and where it comes from (a host, or `apple`). */
export type VoiceHint =
  | { kind: 'listening'; levels: number[]; elapsed: number; text: string }
  | { kind: 'downloadAsk'; bytes: number | null; source: string }
  | { kind: 'downloading'; fraction: number; receivedMB: number; totalMB: number }
  | { kind: 'downloaded' }
  | { kind: 'downloadFailed'; reason: string }
  | { kind: 'sent'; text: string; elapsed: number }
  | { kind: 'discarded'; reason: string; elapsed: number }
  | { kind: 'micDenied' };

/** The guide's voice step's readout of the last try (`voice.onTrial`); `levels` are bar heights in pt, 0–20. */
interface VoiceTrial { levels: number[]; elapsed: string; transcript: string }

/** The recording hint's reasons. */
const HINT = {
  get tooShort() { return i18n.t('appCommon:pushToTalk.hint.tooShort'); },
  get nothingHeard() { return i18n.t('appCommon:pushToTalk.hint.nothingHeard'); },
  get notSent() { return i18n.t('appCommon:pushToTalk.hint.notSent'); },
  get micAllowed() { return i18n.t('appCommon:pushToTalk.hint.micAllowed'); },
  get recognitionFailed() { return i18n.t('appCommon:pushToTalk.hint.recognitionFailed'); },
  get notStarted() { return i18n.t('appCommon:pushToTalk.hint.notStarted'); },
  get micLost() { return i18n.t('appCommon:pushToTalk.hint.micLost'); },
  get micSilent() { return i18n.t('appCommon:pushToTalk.hint.micSilent'); },
  get micDenied() { return i18n.t('appCommon:pushToTalk.hint.micDenied'); },
  get modelNeeded() { return i18n.t('appCommon:pushToTalk.hint.modelNeeded'); },
  get downloading() { return i18n.t('appCommon:pushToTalk.hint.downloading'); },
  get unavailable() { return i18n.t('appCommon:pushToTalk.hint.unavailable'); },
  get busy() { return i18n.t('appCommon:pushToTalk.hint.busy'); },
  get stopped() { return i18n.t('appCommon:pushToTalk.hint.stopped'); },
};

/** C12 `mic.start` errors with words of their own; `permission_denied` shows the denied card instead. */
const START_FAILED = ['mic_busy', 'no_audio_device', 'locale_unsupported', 'asr_unavailable'] as const;

/** C12 `speech.fetch` errors with words of their own. */
const FETCH_FAILED = ['download_failed', 'locale_unsupported'] as const;

/** Right Option alone counts as push-to-talk once held this long. */
const PRESS_WINDOW_MS = 150;
/** How long after the press the microphone waits for the press's own language read before it opens in the last one read. */
const LOCALE_WAIT_MS = 150;
/** How long the sent or discarded hint stays. */
const RESULT_LINGER_MS = 1500;
/** A shorter hold is discarded as too short. */
const MIN_HOLD_MS = 300;
/** 按一下说话: the helper ends listening after this much silence following speech (mic.start `end_silence_ms`), or after this
 *  long without speech (`no_speech_ms`), which records nothing. */
export const END_SILENCE_MS = 800;
export const NO_SPEECH_MS = 8000;
/** Minimum gap between mid-speech chat prewarm requests across utterances. */
const PREWARM_COOLDOWN_MS = 30_000;
/** The hint's bars. */
const HINT_BARS = 12;
/** The trial readout's bars and their height. */
const TRIAL_BARS = 40;
const TRIAL_BAR_HEIGHT = 20;

/** The ops push-to-talk calls on the hot key, the model and the microphone; a helper whose `hello.ops` lacks one has no
 *  push-to-talk. */
const NEEDED_OPS = ['ptt.register', 'ptt.unregister', 'speech.model', 'speech.fetch', 'mic.start', 'mic.stop'];

/** The helper connection's own failures: they do not say which key the helper holds. */
export const UNSURE = ['helper_timeout', 'protocol_error', 'helper_exited'] as const;

/** `tap` on start: 按一下说话's press, whose recording ends on the silence the helper hears. */
export type SharedVoicePress = (action: 'start' | 'stop' | 'discard', cancelled?: () => void, options?: { tap: boolean }) => void;
interface PushToTalkPorts {
  /** A per-press destination captured before any typing delay, only after an explicit choice. */
  sharedVoice?(): SharedVoicePress | null;
  /** A panel refusal, loss of focus or recorder failure can end a hover recording before pointer up. */
  onDockEnd?(): void;
  onAvailability?(): void;
  /** `hello` is the running helper's last hello answer, null while none runs. */
  helper: HelperPort & { readonly hello: Record<string, unknown> | null };
  agentd: AgentdApi['text'];
  /** The T1 marks of the line `/say` took. */
  marks?: TurnMarks;
  /** C3 `stop_speech` with reason `barge_in`. */
  stopSpeech(turnGeneration?: number): void;
  /** Every change of the recording hint; null is none shown. */
  onHint(hint: VoiceHint | null): void;
  /** With every change of the hint, the try's readout for the guide's voice step. */
  onTrial?(trial: VoiceTrial): void;
  /** Read on every press, which its recording is sent only in: a locale identifier such as zh-CN. Never rejects. */
  locale(): Promise<string>;
  /** Read on every press: config.json `mic_device`, a C12 `mic.devices` id; empty or absent records the system's default input. */
  micDevice?(): string;
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /** A system notification, as quick input posts for a refused key. */
  notify?(title: string, body: string): void;
  /** The helper refused a saved key with error `code`: config.json goes back to `kept`, the key it still holds, and the settings
   *  page reads again. */
  refused?(kept: string | null, code: string): void;
  /** config.json's `voice_hotkey` now; a refusal hands `refused` the key to write back only while this is still the refused key. */
  savedHotkey(): unknown;
  /** Esc as a global hot key while 按一下说话 listens: `hold` takes it with what a press does, `release` gives it back. */
  escape?: { hold(pressed: () => void): void; release(): void };
  /** Asked once at each press (voiceFrontWindow): the window in front then, which its `/say` names as `look_window`; null
   *  names none. */
  frontWindow?(): Promise<LookWindow | null>;
  platform: ShellPlatform;
}

/** A page's web contents, as far as `talkFrom` watches its document end. */
export interface TalkPage {
  on(event: 'destroyed' | 'render-process-gone', listener: () => void): unknown;
  on(event: 'did-start-navigation', listener: (d: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  off(event: 'destroyed' | 'render-process-gone', listener: () => void): unknown;
  off(event: 'did-start-navigation', listener: (d: { isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  isDestroyed(): boolean;
}

/** A window `/say`'s `look_window` names. */
export interface LookWindow { windowId: number; pid: number }

/** PushToTalkPorts.frontWindow: the last attention beat's front window while agentd's screen intake reads, else (paused or
 *  not yet known) the one `frontNow` reads at the press, since the user's own ask may read it for that turn. null while
 *  屏幕识读 is off, or when that window is this shell's or has no id or pid. The blacklist, private windows and secure
 *  input are agentd's and the reader's to refuse. */
export async function voiceFrontWindow(screenReading: boolean, reading: boolean, sample: AttentionSample | null,
  ownPids: readonly number[], frontNow: () => Promise<{ pid: number | null; windowId: number | null } | null>): Promise<LookWindow | null> {
  if (!screenReading) return null;
  const front = reading ? sample?.front ?? null : await frontNow();
  if (front === null || front.pid === null || front.windowId === null || ownPids.includes(front.pid)) return null;
  return { windowId: front.windowId, pid: front.pid };
}

const isChinese = (c: number) => (c >= 0x3000 && c <= 0x303f) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff)
  || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef) || (c >= 0x20000 && c <= 0x2ffff);

/** Whitespace collapsed, none between Chinese characters (full-width punctuation
 *  included), trimmed and cut to the 2000 code points `POST /say` takes. */
export function normalizeTranscript(s: string): string {
  const collapsed: string[] = [];
  for (const c of s) {
    if (/\p{White_Space}/u.test(c)) {
      if (collapsed.at(-1) !== ' ') collapsed.push(' ');
    } else collapsed.push(c);
  }
  const out = collapsed.filter((c, i) => !(c === ' ' && i > 0 && i + 1 < collapsed.length
    && isChinese(collapsed[i - 1]!.codePointAt(0)!) && isChinese(collapsed[i + 1]!.codePointAt(0)!)));
  return [...out.join('').trim()].slice(0, MAX_SAY).join('').trim();
}

const LOCALES = new Map([['zh-Hans', 'zh-CN'], ['en', 'en-US'], ['ja', 'ja-JP']]);

/** The locale of the reply language; without one (`auto`, `harness`) the display language's. */
function speechLocale(replyLanguage: string | null, uiLanguage: UiLanguage): string {
  return LOCALES.get(replyLanguage ?? uiLanguage) ?? LOCALES.get(uiLanguage)!;
}

/** speechLocale of the language she replies in now, `GET /state` `reply_language`: a picked language, or under `auto` the one
 *  agentd pinned from the chat. `harness` (null) and no answer take the display language. */
export async function replyLocale(agentd: AgentdApi['json'], uiLanguage: UiLanguage): Promise<string> {
  let language: unknown = null;
  try {
    const reply = await agentd('GET', '/state');
    if (reply.status === 200) language = reply.body?.reply_language;
  } catch { /* agentd down: the system's language */ }
  return speechLocale(typeof language === 'string' ? language : null, uiLanguage);
}

/** The short recovery for a role runtime's `code`; null for any other code. */
function shortRecovery(code: string, runtime: string | null): string | null {
  if (code === 'native_login_required' && runtime === 'codex') return i18n.t('appCommon:pushToTalk.recovery.codexLogin');
  if (code === 'native_login_required' && runtime === 'claude') return i18n.t('appCommon:pushToTalk.recovery.claudeLogin');
  if (code === 'local_runtime_missing' || code === 'bundled_runtime_missing') return i18n.t('appCommon:pushToTalk.recovery.runtimeMissing');
  if (code === 'runtime_protocol_unavailable' || code === 'runtime_version_not_verified') return i18n.t('appCommon:pushToTalk.recovery.protocolUnavailable');
  return null;
}

const REJECTED = ['no_commitments', 'switching', 'no_llm', 'invalid_text', 'no_pending_approval', 'ambiguous_approval',
  'no_task', 'ambiguous_task', 'shutting_down', 'resetting'] as const;

/** What a `/say` refusal shows; `runtime` is the role runtime a 503 names. */
export function rejectedHint(error: string, runtime: string | null): string {
  return shortRecovery(error, runtime) ?? (oneOf(REJECTED, error) ? i18n.t(`appCommon:pushToTalk.rejected.${error}`) : HINT.notSent);
}

/** A bar's height as a share of the full height: a log scale over the 50 dB above −50 dBFS. */
export const voiceLevel = (rms: number) => (rms > 0 ? Math.min(Math.max((20 * Math.log10(rms) + 50) / 50, 0), 1) : 0);

/** Push-to-talk events folded into the hint and the trial readout. Times are Unix ms. */
class HintTracker {
  state: VoiceHint | null = null;
  private levels: number[] = [];
  private pressedAt = 0;
  private lastAt = 0;
  private text = '';

  /** A new try starts. */
  press(at: number): void {
    this.levels = [];
    this.pressedAt = this.lastAt = at;
    this.text = '';
    this.listening();
  }

  micDenied(): void { this.state = { kind: 'micDenied' }; }

  ask(bytes: number | null, source: string): void { this.state = { kind: 'downloadAsk', bytes, source }; }

  downloaded(): void { this.state = { kind: 'downloaded' }; }

  downloadFailed(reason: string): void { this.state = { kind: 'downloadFailed', reason }; }

  downloading(fraction: number, receivedMB: number, totalMB: number): void {
    this.state = { kind: 'downloading', fraction, receivedMB, totalMB };
  }

  recording(at: number): void {
    this.lastAt = at;
    this.listening();
  }

  level(rms: number, at: number): void {
    this.levels = [...this.levels, rms].slice(-TRIAL_BARS);
    this.lastAt = at;
    if (this.state?.kind === 'listening') this.listening();
  }

  /** `speech.partial` carries the settled text and the words still changing together. */
  transcript(text: string, at: number): void {
    this.text = text;
    this.lastAt = at;
    if (this.state?.kind === 'listening') this.listening();
  }

  sent(text: string, releasedAt: number): void { this.state = { kind: 'sent', text, elapsed: (releasedAt - this.pressedAt) / 1000 }; }

  discarded(reason: string, releasedAt: number): void {
    this.state = { kind: 'discarded', reason, elapsed: (releasedAt - this.pressedAt) / 1000 };
  }

  dismiss(): void { this.state = null; }

  get trial(): VoiceTrial {
    const s = Math.max(0, Math.trunc((this.lastAt - this.pressedAt) / 1000)), two = (n: number) => String(n).padStart(2, '0');
    return { levels: this.levels.map((rms) => voiceLevel(rms) * TRIAL_BAR_HEIGHT), elapsed: `${two(Math.floor(s / 60))}:${two(s % 60)}`,
      transcript: this.text };
  }

  private listening(): void {
    this.state = { kind: 'listening', levels: this.levels.slice(-HINT_BARS).map(voiceLevel), elapsed: (this.lastAt - this.pressedAt) / 1000,
      text: this.text };
  }
}

/** `typing` is a hold that turned out to be Option typing. */
type Phase = 'idle' | 'collaboration' | 'confirming' | 'typing' | 'starting' | 'recording' | 'stopping';

export class PushToTalk {
  /** The name the helper refused (another program holds it, or no grant for right Option); null otherwise. */
  failedHotkey: string | null = null;
  /** The helper's error code for `failedHotkey`; null with it. */
  failedCode: string | null = null;
  private readonly ports: PushToTalkPorts;
  /** The hot key's config.json name; null is no hold key, though 说话 still records. */
  private name: string | null;
  private agentdRunning = false;
  /** A helper runs and its `hello.ops` holds every op of NEEDED_OPS. */
  private helperCapable = false;
  /** Bumped when the helper goes, which drops its registration. */
  private helperEpoch = 0;
  /** The name the helper has registered now. */
  private registered: string | null = null;
  /** A ptt.register reply said nothing of the helper's key (UNSURE): `registered` is not known, and the next sync registers
   *  again. */
  private unsure = false;
  private registering: Promise<void> = Promise.resolve();
  /** A hot key is being recorded: the helper holds no key. */
  private paused = false;
  /** The helper held the saved key when the recording began. */
  private sharedAtPause = false;
  /** The helper epoch whose ptt.register refused `failedHotkey` outright: that name is not asked again in it. */
  private refusedIn: number | null = null;
  /** The helper's last `microphone` grant. */
  private mic: unknown = null;
  private phase: Phase = 'idle';
  private pressedAt = 0;
  /** The window in front at the press. */
  private pressedOn: Promise<LookWindow | null> = Promise.resolve(null);
  /** When the press passed its window and barged in. */
  private startedAt = 0;
  /** Set once the key is let go after the press. */
  private releasedAt: number | null = null;
  /** Bumped when agentd stops or locale is invalidated, so stale in-flight locale reads are not shared. */
  private agentdEpoch = 0;
  /** The speech locale read at the press, which its recording takes; null when the press read none or it was invalidated. */
  private pressLocale: Promise<string> | null = null;
  private localeRefresh: { epoch: number; promise: Promise<string> } | null = null;
  /** The locale the last read gave since agentd started or the locale was invalidated; null while none did. */
  private lastLocale: string | null = null;
  /** Whether the press's own read named the locale its microphone opened in. */
  private inPressLanguage: Promise<boolean> = Promise.resolve(true);
  /** `ptt.typed` came while right Option recorded or started to. */
  private typedWhileHeld = false;
  /** Locale for which speech.model said ready in this helper run; null when not yet confirmed. */
  private modelReadyLocale: string | null = null;
  /** The locale and size of the model the ask shows. */
  private asked: { locale: string; bytes: number | null } | null = null;
  /** The speech.fetch session downloading the model and its cancel; null while none runs. */
  private fetching: { session: string; abort: AbortController } | null = null;
  private _held = false;
  private share: SharedVoicePress | null = null;
  private session: string | null = null;
  private sessions = 0;
  /** Bumped at each press, so that a page going ends only the press it began. */
  private presses = 0;
  /** Session for which mid-speech prewarm already fired. */
  private prewarmedSession: string | null = null;
  /** Unix ms of the last mid-speech prewarm request; reset when agentd stops. */
  private lastPrewarmAt = -Infinity;
  private cancelConfirm: (() => void) | null = null;
  private cancelDismissal: (() => void) | null = null;
  /** The recording is 按一下说话's, which the helper's mic.silence, a second tap or Esc ends. */
  private tapping = false;
  private dock = false;
  /** The recording ends without /say: with this hint, or '' for none. */
  private dropAs: string | null = null;
  /** The press's `talk` caller waiting for its answer: the start's until its release, then the release's. */
  private told: ((why: string | null) => void) | null = null;
  private readonly hint = new HintTracker();

  /** `name`: config.json `voice_hotkey` at launch. */
  constructor(name: string, ports: PushToTalkPorts) {
    this.ports = ports;
    this.name = canonicalHotkey(name, ports.platform) === null ? null : name;
    if (this.name === null) ports.log(`VOICE bad_hotkey ${name}`);
  }

  /** `desktop.onState`'s `pips.voice`: off while 说话 would do nothing (agentd not running with voice, or no capable helper).
   *  A refused or cleared key leaves it on: 说话 records without the key, and `failedHotkey` tells of a refusal. */
  get voice(): 'off' | 'on' | 'denied' {
    if (!this.agentdRunning || !this.helperCapable) return 'off';
    return this.mic === 'denied' ? 'denied' : 'on';
  }

  /** The key the helper holds is the saved one; while a shortcut is recorded, as it was before. */
  get canShare(): boolean {
    return this.agentdRunning && this.name !== null && (this.paused ? this.sharedAtPause : this.registered === this.name) && this.voice === 'on';
  }

  /** The key is down, from `ptt.down` until it is let go or can no longer be. */
  get held(): boolean { return this._held; }

  /** The helper said hello (true) or went (false); its registration goes with it. */
  helper(running: boolean): void {
    const ops = this.ports.helper.hello?.ops;
    this.helperCapable = running && Array.isArray(ops) && NEEDED_OPS.every((op) => ops.includes(op));
    if (!running) {
      this.helperEpoch += 1;
      this.mic = null;
      this.modelReadyLocale = null;
      this.dropAsk();
      this.registered = null;
      this.unsure = false;
      if (this.share) this.dropAs = '';
      // Neither the release nor the recording outlives the helper, with a registered key or from 说话.
      this.released();
    }
    this.sync();
  }

  /** Push-to-talk is on while agentd runs. */
  agentd(running: boolean): void {
    this.agentdRunning = running;
    if (!running) {
      this.agentdEpoch += 1;
      this.pressLocale = null;
      this.localeRefresh = null;
      this.lastLocale = null;
      this.prewarmedSession = null;
      this.lastPrewarmAt = -Infinity;
      this.dropAsk();
      // A recording of 按一下说话 or 说话 ends without /say, and before the hot key's unregistering could send it.
      if (this.phase !== 'idle') {
        this.ports.log('VOICE dropped: voice off');
        this.dropAs = '';
        this.released();
      }
    }
    this.sync();
  }

  /** Clears the cached microphone grant so the next press re-checks permissions.status. */
  invalidatePermissions(): void {
    this.mic = null;
  }

  /** Drops the reply locale read so far, so a recording not yet started reads it again. */
  invalidateLocale(): void {
    this.agentdEpoch += 1;
    this.pressLocale = null;
    this.localeRefresh = null;
    this.lastLocale = null;
  }

  /** Invalidates the reply locale and starts reading it again while agentd runs, for a press to join. */
  refreshLocale(): void {
    this.invalidateLocale();
    if (!this.agentdRunning) return;
    void this.resolveLocale();
  }

  /** Empty drops the hold key; a name that is no hot key keeps the current one. */
  hotkeySaved(name: string): void {
    if (name === '') {
      this.name = null;
      this.ports.log('VOICE hotkey cleared');
    } else if (canonicalHotkey(name, this.ports.platform) === null) {
      return this.ports.log(`VOICE bad_hotkey ${name}`);
    } else {
      this.name = name;
      this.failedHotkey = null;
      this.failedCode = null;
      this.ports.log(`VOICE hotkey_updated ${name}`);
    }
    this.sync();
  }

  /** While a hot key is recorded (`on`) the helper lets the key go, so that pressing it reaches the recording; `on` false
   *  registers the name saved by then. */
  pause(on: boolean): void {
    if (on === this.paused) return;
    if (on) this.sharedAtPause = this.canShare;
    this.paused = on;
    this.sync();
  }

  /** `talk` from a page: a start whose press has not answered yet ends unsent, as cancelled, when that page closes, loads
   *  another document or crashes. */
  talkFrom(phase: 'start' | 'stop', page: TalkPage | null): Promise<string | null> {
    const before = this.presses;
    const told = this.talk(phase);
    const press = this.presses;
    // A refused start began no press of this page's.
    if (phase === 'stop' || page === null || press === before) return told;
    const gone = () => {
      if (!this.dock || this.presses !== press) return;
      this.ports.log('VOICE dropped: page gone');
      this.dropAs = '';
      this.released();
    };
    if (page.isDestroyed()) {
      gone();
      return told;
    }
    const navigated = (d: { isMainFrame: boolean; isSameDocument: boolean }) => { if (d.isMainFrame && !d.isSameDocument) gone(); };
    page.on('destroyed', gone);
    page.on('render-process-gone', gone);
    page.on('did-start-navigation', navigated);
    void told.then(() => {
      page.off('destroyed', gone);
      page.off('render-process-gone', gone);
      page.off('did-start-navigation', navigated);
    });
    return told;
  }

  /** 说话 on her hover buttons and the chat's mic:`start` is a press of the key that records at once (no wait for Option
   *  typing), `stop` its release. Nothing while agentd is not running or the helper cannot record. Each press answers its
   *  caller once, on the start while held, else on the release: null when sent or nothing is left to say, else why nothing
   *  was sent. Never rejects. */
  talk(phase: 'start' | 'stop'): Promise<string | null> {
    if (phase === 'stop') {
      const told = new Promise<string | null>((resolve) => {
        if (!this.dock || this.told === null) return resolve(null);
        this.tell(null);
        this.told = resolve;
      });
      // A denial while held left the hint for this release to take away.
      if (this.dock) this.released();
      else if (this.phase === 'idle' && !this.tapping) this.released();
      return told;
    }
    if (!this.agentdRunning || !this.helperCapable || this.phase !== 'idle') {
      if (!this.dock) this.ports.onDockEnd?.();
      this.ports.log('VOICE talk unavailable');
      return Promise.resolve(this.agentdRunning && this.helperCapable ? HINT.busy : HINT.unavailable);
    }
    this.dock = !this.tapping;
    this._held = true;
    this.startPress();
    const told = new Promise<string | null>((resolve) => { this.told = resolve; });
    void this.begin();
    return told;
  }

  private tell(why: string | null): void {
    const told = this.told;
    this.told = null;
    told?.(why);
  }

  /** 按一下说话's key: starts listening at once as 说话 does, with Esc held; while it listens, sends what it heard. */
  tap(): void {
    if (!this.agentdRunning || !this.helperCapable) return this.ports.log('VOICE tap unavailable');
    if (this.tapping) return this.released();
    if (this.phase !== 'idle') return this.ports.log('VOICE tap busy');
    this.tapping = true;
    this.dropAs = null;
    this.ports.escape?.hold(() => this.drop(''));
    void this.talk('start');
  }

  /** Ends 按一下说话's recording without sending it, showing `hint` ('' shows none). */
  private drop(hint: string): void {
    if (!this.tapping) return;
    if (hint === '') this.ports.log('VOICE tap cancelled');
    this.dropAs = hint;
    this.released();
  }

  /** The microphone mic.start named went while it recorded: the recording ends without /say, held or tapped. */
  private lost(): void {
    this.ports.log('VOICE mic_lost');
    this.dropAs = HINT.micLost;
    this.released();
  }

  /** The microphone stopped giving sound during a hold: the recording ends without /say. */
  private silent(): void {
    this.ports.log('VOICE mic_silent');
    this.dropAs = HINT.micSilent;
    this.released();
  }

  /** 下载 or 重试 on the model's ask or failure: speech.fetch for the locale asked about, the download hint while it runs,
   *  then the result. Nothing while one runs or no ask is shown. */
  async download(): Promise<void> {
    const asked = this.asked, shown = this.hint.state?.kind;
    if (this.fetching !== null || asked === null || (shown !== 'downloadAsk' && shown !== 'downloadFailed')) return;
    const fetching = { session: `ptt-${++this.sessions}`, abort: new AbortController() };
    this.fetching = fetching;
    this.ports.log('VOICE asset_download');
    this.emit((h) => h.downloading(0, 0, (asked.bytes ?? 0) / 1e6));
    const reply = await this.ports.helper.request('speech.fetch', { session: fetching.session, locale: asked.locale }, fetching.abort.signal);
    // Voice went off meanwhile (dropAsk).
    if (this.fetching !== fetching) return;
    this.fetching = null;
    this.cancelDismissal?.();
    if (!reply.ok) {
      this.ports.log(`VOICE failed speech.fetch ${reply.error.code}`);
      const code = reply.error.code;
      return this.emit((h) => h.downloadFailed(oneOf(FETCH_FAILED, code) ? i18n.t(`appCommon:pushToTalk.fetchFailed.${code}`)
        : i18n.t('appCommon:downloadError')));
    }
    this.ports.log('VOICE model_fetched');
    this.modelReadyLocale = asked.locale;
    this.asked = null;
    this.emit((h) => h.downloaded());
    this.dismissLater();
  }

  /** A helper event. */
  event(name: string, data: Record<string, unknown>): void {
    // A keyboard release or modifier chord cannot finish a press from a different surface.
    if (name.startsWith('ptt.') && (this.dock || this.tapping)) return;
    // While a hot key is recorded the key is being let go: its press would wait on a release the helper never sends.
    if (name === 'ptt.down' && this.paused) return;
    if (name === 'ptt.down') return this.pressed();
    if (name === 'ptt.up') return this.released();
    if (name === 'ptt.typed') return this.typed();
    if (name === 'speech.download' && this.fetching !== null && data.session === this.fetching.session && typeof data.fraction === 'number'
      && typeof data.completed === 'number' && typeof data.total === 'number') {
      // Read as bytes: the system's progress does not name its unit.
      return this.emit((h) => h.downloading(data.fraction as number, data.completed as number / 1e6, data.total as number / 1e6));
    }
    if (data.session !== this.session || this.session === null) return;
    const now = this.ports.now();
    // Without 按一下说话's end_silence_ms and no_speech_ms the helper sends mic.silence only once its input stopped for good.
    if (name === 'mic.silence') return !this.tapping ? this.silent() : data.heard === true ? this.released() : this.drop(HINT.nothingHeard);
    if (name === 'mic.lost') return this.lost();
    if (name === 'mic.level' && typeof data.rms === 'number') this.emit((h) => h.level(data.rms as number, now));
    else if (name === 'speech.partial' && typeof data.text === 'string') {
      this.emit((h) => h.transcript(data.text as string, now));
      if (normalizeTranscript(data.text) !== '') this.maybePrewarm(now);
    }
  }

  /** Warms the chat session once the user starts speaking, at most once per press and cooldown window. */
  private maybePrewarm(now: number): void {
    if (!this.agentdRunning || (this.phase !== 'starting' && this.phase !== 'recording')
      || this.releasedAt !== null || this.typedWhileHeld || this.session === null) return;
    if (this.prewarmedSession === this.session || now - this.lastPrewarmAt < PREWARM_COOLDOWN_MS) return;
    this.prewarmedSession = this.session;
    this.lastPrewarmAt = now;
    void this.ports.agentd('POST', '/chat/prewarm', {}).catch(() => {});
  }

  private sync(): void {
    this.registering = this.registering.then(() => this.register()).finally(() => this.ports.onAvailability?.());
  }

  /** The helper holds the wanted name, or none; a refused name leaves the key held before, as the helper does. A reply that
   *  does not say which key it holds marks the wanted name as not registered until a later sync registers it. Only the
   *  reply to the name still wanted changes it, its status or config.json. */
  private async register(): Promise<void> {
    const wanted = this.name !== null && !this.paused && this.agentdRunning && this.helperCapable ? this.name : null;
    if (this.registered === wanted && !this.unsure) return;
    // A missing grant is lifted in the system's settings, outside the app: a later sync asks again.
    if (wanted !== null && wanted === this.failedHotkey && this.refusedIn === this.helperEpoch && this.failedCode !== 'permission_denied') return;
    if (wanted === null) {
      this.dropRelease();
      this.registered = null;
      this.unsure = false;
      await this.ports.helper.request('ptt.unregister');
      return;
    }
    const epoch = this.helperEpoch;
    const reply = await this.ports.helper.request('ptt.register', { combo: wanted });
    if (epoch !== this.helperEpoch) return;
    if (!reply.ok) {
      const code = reply.error.code, current = this.name === wanted;
      if (oneOf(UNSURE, code)) {
        // The helper may have swapped the key, and a swap sends no release of the old one.
        if (this.registered !== null || this.unsure) this.dropRelease();
        this.registered = null;
        this.unsure = true;
        if (current) {
          this.failedHotkey = wanted;
          this.failedCode = code;
          this.refusedIn = null;
          this.ports.refused?.(null, code);
        }
        return this.ports.log(`VOICE hotkey_unsure ${wanted} code=${code}`);
      }
      if (!current) return this.ports.log(`VOICE hotkey_failed ${wanted} code=${code} superseded`);
      const kept = this.registered;
      if (this.failedHotkey !== wanted && reply.error.code === 'hotkey_taken') {
        const caps = (name: string) => hotkeyCaps(name, this.ports.platform);
        this.ports.notify?.(i18n.t('appCommon:hotkey.voiceTitle'), kept === null ? i18n.t('appCommon:hotkey.taken', { name: caps(wanted) })
          : i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(wanted), kept: caps(kept) }));
      }
      const told = this.failedHotkey === wanted && this.failedCode === code && this.refusedIn === epoch;
      this.failedHotkey = wanted;
      this.failedCode = code;
      this.refusedIn = epoch;
      if (kept !== null) this.name = kept;
      if (told) return;
      this.ports.refused?.(this.ports.savedHotkey() === wanted ? kept : null, code);
      return this.ports.log(`VOICE hotkey_failed ${wanted} code=${reply.error.code}`);
    }
    if (this.registered !== null || this.unsure) this.dropRelease();
    this.registered = wanted;
    this.unsure = false;
    this.failedHotkey = null;
    this.failedCode = null;
    const grants = await this.ports.helper.request('permissions.status');
    if (grants.ok) this.mic = grants.result.microphone;
  }

  /** Only the registered key loses its release. Never submit a live utterance on a settings change. */
  private dropRelease(): void {
    if (this.dock || this.tapping) return;
    if (this.phase !== 'idle') this.dropAs = '';
    this.released();
  }

  private pressed(): void {
    this._held = true;
    // A press while the last one still records or starts to: its release was lost, so that recording goes unsent.
    if (this.phase === 'collaboration' || this.phase === 'recording' || (this.phase === 'starting' && this.releasedAt === null)) {
      this.ports.log('VOICE dropped: release lost');
      this.dropAs = '';
      return this.released();
    }
    if (this.phase !== 'idle') {
      // The key is held again, so the earlier release no longer counts.
      if (this.phase === 'starting') {
        this.releasedAt = null;
        this.typedWhileHeld = false;
      }
      return;
    }
    this.startPress();
    this.confirm();
  }

  /** A press from idle: confirming, with the shared voice and the window in front read now. */
  private startPress(): void {
    // A /say still on its way no longer answers its caller: the new press owns the hint, as below.
    this.tell(null);
    this.presses += 1;
    this.phase = 'confirming';
    this.pressedAt = this.ports.now();
    this.share = this.ports.sharedVoice?.() ?? null;
    this.pressedOn = this.share ? Promise.resolve(null) : this.ports.frontWindow?.() ?? Promise.resolve(null);
    this.releasedAt = null;
    this.typedWhileHeld = false;
    // Under auto a chat turn re-pins the reply language without any event here: read it at every press, which its recording is sent only in.
    this.pressLocale = !this.share && this.agentdRunning ? this.resolveLocale() : null;
  }

  /** A key typed while right Option or right Ctrl is held means Option typing or a Ctrl shortcut,
   *  which the helper reports as `ptt.typed`. */
  private typed(): void {
    if (!this.lone()) return;
    if (this.phase === 'confirming') {
      this.phase = 'typing';
      this.cancelConfirm?.();
      this.cancelConfirm = null;
    } else if (this.phase === 'collaboration') {
      this.share?.('discard');
      this.share = null;
      this.phase = 'typing';
    } else if (this.phase === 'starting' || this.phase === 'recording') this.typedWhileHeld = true;
  }

  /** The key the helper holds, which the saved name replaces only once it registers, is right Option or right Ctrl on its own. */
  private lone(): boolean {
    const held = this.registered ?? this.name;
    const canonical = held === null ? null : canonicalHotkey(held, this.ports.platform);
    return canonical === 'right_option' || canonical === 'right_control';
  }

  /** A key of its own starts at once, right Option or right Ctrl alone once held for the window. */
  private confirm(): void {
    const held = this.ports.now() - this.pressedAt;
    if (this.lone() && held < PRESS_WINDOW_MS) {
      this.cancelConfirm = this.ports.after(PRESS_WINDOW_MS - held, () => {
        this.cancelConfirm = null;
        if (this.phase === 'confirming') this.confirm();
      });
      return;
    }
    void this.begin();
  }

  /** A barge-in, then by the microphone grant. */
  private async begin(): Promise<void> {
    this.startedAt = this.ports.now();
    if (this.share) {
      this.phase = 'collaboration';
      const press = this.share;
      press('start', () => {
        if (this.share !== press || this.phase !== 'collaboration') return;
        this._held = false;
        this.idle();
        this.tell(HINT.stopped);
      }, { tap: this.tapping });
      return;
    }
    this.phase = 'starting';
    this.bargeIn();
    if (this.mic === 'granted') return this.record();
    const grants = await this.ports.helper.request('permissions.status');
    if (!grants.ok) return this.failed('permissions.status', grants.error.code);
    this.mic = grants.result.microphone;
    if (this.mic === 'granted') return this.record();
    if (this.mic === 'notDetermined') return this.requestAccess();
    this.micDenied();
  }

  private bargeIn(): void {
    // After synthesis ends agentd has nothing left to cancel while the avatar still plays its buffer.
    this.ports.stopSpeech();
    void (async () => {
      let status = 0, generation: unknown;
      try {
        const reply = await this.ports.agentd('POST', '/turn/cancel', { reason: 'barge_in' }, {});
        status = reply.status;
        generation = asObject(JSON.parse(reply.body))?.generation;
      } catch { /* status 0 */ }
      if (status !== 202) this.ports.log(`VOICE barge_in status=${status}`);
      // The avatar also drops queued speech older than the new generation.
      if (status === 202 && Number.isInteger(generation)) this.ports.stopSpeech(generation as number);
    })();
  }

  /** The press that asked records nothing. */
  private async requestAccess(): Promise<void> {
    this.idle();
    // The prompt outlasts the press: its answer goes to this press's caller, unless a new press began meanwhile.
    const told = this.told;
    this.told = null;
    const reply = await this.ports.helper.request('permissions.request', { kind: 'microphone' });
    if (this.phase !== 'idle' || this.told !== null) {
      // A press began while the prompt was up: it keeps its hint, its recording and its caller.
      if (reply.ok) this.mic = reply.result.state;
      return told?.(!reply.ok ? HINT.notStarted : this.mic === 'granted' ? HINT.micAllowed : HINT.micDenied);
    }
    this.told = told;
    if (!reply.ok) return this.failed('permissions.request', reply.error.code);
    this.mic = reply.result.state;
    if (this.mic === 'granted') this.retryHint();
    else this.micDenied();
    // The key was let go while the prompt was up, so no release dismisses this hint.
    this.dismissLater();
  }

  /** The retry hint. */
  private retryHint(): void {
    this.cancelDismissal?.();
    this.emit((h) => {
      h.press(this.pressedAt);
      h.discarded(HINT.micAllowed, this.pressedAt);
    });
    this.tell(HINT.micAllowed);
  }

  private micDenied(): void {
    this.mic = 'denied';
    this.idle();
    this.ports.log('VOICE mic_denied');
    this.cancelDismissal?.();
    this.emit((h) => h.micDenied());
    this.tell(HINT.micDenied);
    // The key was let go while the grant was read, so no release dismisses this hint.
    if (this.releasedAt !== null) this.dismissLater();
  }

  private resolveLocale(): Promise<string> {
    const epoch = this.agentdEpoch;
    if (this.localeRefresh !== null && this.localeRefresh.epoch === epoch) return this.localeRefresh.promise;
    const promise = this.ports.locale().then((locale) => {
      if (this.localeRefresh?.promise === promise) this.localeRefresh = null;
      if (this.agentdEpoch === epoch) this.lastLocale = locale;
      return locale;
    });
    this.localeRefresh = { epoch, promise };
    return promise;
  }

  private async record(): Promise<void> {
    // The model is still downloading: the press records nothing and the download hint stays.
    if (this.fetching !== null) {
      this.ports.log('VOICE model_downloading');
      this.idle();
      return this.tell(HINT.downloading);
    }
    this.phase = 'starting';
    this.cancelDismissal?.();
    this.emit((h) => h.press(this.pressedAt));
    const session = `ptt-${++this.sessions}`;
    this.session = session;
    const read = this.pressLocale ?? this.resolveLocale();
    // A slow read opens the microphone in the last locale read whose model is there; stop() sends it only if the read agrees.
    const guess = this.lastLocale !== null && this.lastLocale === this.modelReadyLocale ? this.lastLocale : null;
    const locale = guess === null ? await read : await new Promise<string>((resolve) => {
      const cancel = this.ports.after(Math.max(0, this.pressedAt + LOCALE_WAIT_MS - this.ports.now()), () => resolve(guess));
      void read.then((l) => {
        cancel();
        resolve(l);
      });
    });
    this.inPressLanguage = read.then((l) => l === locale);
    if (this.tapped()) return;
    if (this.modelReadyLocale !== locale && !(await this.modelThere(locale))) {
      this.session = null;
      return;
    }
    if (this.tapped()) return;
    const device = this.ports.micDevice?.() ?? '';
    const reply = await this.ports.helper.request('mic.start', { session, locale, level_events: true, ...(device && { device }),
      ...(this.tapping && { end_silence_ms: END_SILENCE_MS, no_speech_ms: NO_SPEECH_MS }) });
    if (!reply.ok) {
      this.session = null;
      if (reply.error.code !== 'model_missing') return this.failed('mic.start', reply.error.code);
      // The model went after speech.model said ready: the same ask.
      this.modelReadyLocale = null;
      if (await this.modelThere(locale)) this.failed('mic.start', 'model_missing');
      else this.ports.log('VOICE failed mic.start model_missing');
      return;
    }
    this.phase = 'recording';
    this.emit((h) => h.recording(this.ports.now()));
    if (this.releasedAt !== null) await this.stop();
  }

  /** Let go before the microphone opened: a quick tap, which records nothing. */
  private tapped(): boolean {
    const releasedAt = this.releasedAt, dropAs = this.dropAs;
    if (releasedAt === null) return false;
    this.session = null;
    this.idle();
    this.ports.log('VOICE discarded');
    if (dropAs === '') {
      this.emit((h) => h.dismiss());
      this.tell(HINT.stopped);
      return true;
    }
    this.emit((h) => h.discarded(dropAs ?? HINT.tooShort, releasedAt));
    this.dismissLater();
    this.tell(dropAs ?? HINT.tooShort);
    return true;
  }

  /** End the captured route without a send when the panel, its permission or its window goes away. */
  endSharing(): void {
    if (!this.share) return;
    this.dropAs = '';
    this.released();
  }

  private idle(): void {
    this.share = null;
    this.phase = 'idle';
    this.dropAs = null;
    if (this.dock) {
      this.dock = this._held = false;
      this.ports.onDockEnd?.();
    }
    if (!this.tapping) return;
    this.tapping = false;
    this._held = false;
    this.ports.escape?.release();
  }

  private released(): void {
    this._held = false;
    switch (this.phase) {
      case 'collaboration': {
        const dropped = this.dropAs !== null;
        this.share?.(dropped ? 'discard' : 'stop');
        this.idle();
        // A press the panel takes answers there.
        return this.tell(dropped ? HINT.stopped : null);
      }
      case 'confirming': {
        const sharing = !!this.share;
        this.idle();
        this.cancelConfirm?.();
        this.cancelConfirm = null;
        if (sharing) return;
        // A tap still stops her, as a press did before the window.
        this.bargeIn();
        const releasedAt = this.ports.now();
        this.cancelDismissal?.();
        this.emit((h) => {
          h.press(this.pressedAt);
          h.discarded(HINT.tooShort, releasedAt);
        });
        return this.dismissLater();
      }
      case 'typing':
        this.idle();
        return;
      case 'starting':
        this.releasedAt ??= this.ports.now();
        return;
      case 'recording':
        this.releasedAt = this.ports.now();
        void this.stop();
        return;
      case 'idle':
        if (this.hint.state?.kind === 'micDenied') this.dismissLater();
        return;
      case 'stopping':
        return;
    }
  }

  private async stop(): Promise<void> {
    this.phase = 'stopping';
    const dropAs = this.dropAs, inPressLanguage = this.inPressLanguage;
    if (dropAs !== null) {
      const dropped = await this.ports.helper.request('mic.stop', { session: this.session, discard: true });
      if (!dropped.ok) this.ports.log(`VOICE failed mic.stop ${dropped.error.code}`);
      this.session = null;
      this.idle();
      if (dropAs === '') {
        this.emit((h) => h.dismiss());
        return this.tell(HINT.stopped);
      }
      this.emit((h) => h.discarded(dropAs, this.releasedAt ?? this.pressedAt));
      this.dismissLater();
      return this.tell(dropAs);
    }
    const reply = await this.ports.helper.request('mic.stop', { session: this.session });
    if (!reply.ok) this.ports.log(`VOICE failed mic.stop ${reply.error.code}`);
    const text = normalizeTranscript(reply.ok && typeof reply.result.text === 'string' ? reply.result.text : '');
    const finalAt = this.ports.now(), releasedAt = this.releasedAt ?? this.pressedAt, held = releasedAt - this.pressedAt;
    // A new press after idle() sets startedAt again.
    const startedAt = this.startedAt;
    this.session = null;
    this.idle();
    if (held < MIN_HOLD_MS || text === '' || this.typedWhileHeld) {
      this.ports.log('VOICE discarded');
      // Typing with the key held was no try at speaking, so the hint goes at once.
      if (this.typedWhileHeld) {
        this.emit((h) => h.dismiss());
        return this.tell(HINT.stopped);
      }
      const why = held < MIN_HOLD_MS ? HINT.tooShort : !reply.ok ? HINT.recognitionFailed : HINT.nothingHeard;
      this.emit((h) => h.discarded(why, releasedAt));
      this.dismissLater();
      return this.tell(why);
    }
    const told = this.told;
    const pressedAt = this.pressedAt, on = await this.pressedOn;
    if (!(await inPressLanguage)) {
      this.ports.log('VOICE discarded: heard in another language');
      if (this.told === told) this.tell(HINT.notSent);
      if (this.pressedAt !== pressedAt) return;
      this.emit((h) => h.discarded(HINT.notSent, releasedAt));
      return this.dismissLater();
    }
    const submitted = markNow();
    const { status, body } = await postSay(this.ports.agentd, { text, source: 'voice',
      voice_timing: { pressed_ms: Math.round(startedAt), released_ms: Math.round(releasedAt), final_ms: Math.round(finalAt) },
      ...(on && { look_window: { window_id: on.windowId, pid: on.pid } }) });
    this.ports.marks?.acceptedBody(status, body, submitted);
    const sent = (status === 202 && typeof body?.line_id === 'string') || ((status === 200 || status === 202) && typeof body?.command === 'string');
    this.ports.log(`VOICE say chars=${[...text].length} status=${status}`);
    const error = typeof body?.error === 'string' ? body.error : '', runtime = typeof body?.runtime === 'string' ? body.runtime : null;
    const why = sent ? null : status === 0 ? HINT.notSent : rejectedHint(error, runtime);
    // A new press told this caller null already (startPress).
    if (this.told === told) this.tell(why);
    // A new press during the request owns the hint now.
    if (this.pressedAt !== pressedAt) return;
    if (why === null) this.emit((h) => h.sent(text, releasedAt));
    else this.emit((h) => h.discarded(why, releasedAt));
    this.dismissLater();
  }

  /** speech.model for `locale`: true when the model is there. Else the press ends with the ask before its download, which
   *  stays until 下载, 以后再说 or voice going off, or with why it cannot record. */
  private async modelThere(locale: string): Promise<boolean> {
    const reply = await this.ports.helper.request('speech.model', { locale });
    if (!reply.ok) {
      this.failed('speech.model', reply.error.code);
      return false;
    }
    const { state, bytes, source } = reply.result;
    if (state === 'ready') {
      this.modelReadyLocale = locale;
      return true;
    }
    if (state !== 'missing') {
      this.failed('speech.model', 'locale_unsupported');
      return false;
    }
    this.ports.log('VOICE model_missing');
    this.idle();
    this.offerModel(locale, { bytes, source });
    this.tell(HINT.modelNeeded);
    return false;
  }

  /** The same explicit download card for the chat hotkey and the isolated dictation panel. */
  offerModel(locale: string, { bytes, source }: Record<string, unknown>): void {
    // A recording of this press keeps its hint: the ask would hide a microphone that is open.
    if (this.fetching || (this.phase !== 'idle' && this.phase !== 'collaboration')) return;
    const asked = { locale, bytes: typeof bytes === 'number' ? bytes : null };
    this.asked = asked;
    this.cancelDismissal?.();
    this.emit((h) => h.ask(asked.bytes, typeof source === 'string' ? source : ''));
  }

  /** Voice went off: the model's ask, its download or its failure no longer holds, so 下载 on it does nothing. */
  private dropAsk(): void {
    this.asked = null;
    this.fetching?.abort.abort();
    this.fetching = null;
    const shown = this.hint.state?.kind;
    if (shown === 'downloadAsk' || shown === 'downloading' || shown === 'downloadFailed') this.emit((h) => h.dismiss());
  }

  /** `op` failed before recording: `permission_denied` is the denied card, any other code a reason for `RESULT_LINGER_MS`. */
  private failed(op: string, code: string): void {
    this.ports.log(`VOICE failed ${op} ${code}`);
    if (code === 'permission_denied') return this.micDenied();
    this.idle();
    this.cancelDismissal?.();
    const why = oneOf(START_FAILED, code) ? i18n.t(`appCommon:pushToTalk.startFailed.${code}`) : HINT.notStarted;
    this.emit((h) => {
      h.press(this.pressedAt);
      h.discarded(why, this.ports.now());
    });
    this.dismissLater();
    this.tell(why);
  }

  private emit(change: (h: HintTracker) => void): void {
    change(this.hint);
    this.ports.onHint(this.hint.state);
    this.ports.onTrial?.(this.hint.trial);
  }

  private dismissLater(): void {
    this.cancelDismissal?.();
    this.cancelDismissal = this.ports.after(RESULT_LINGER_MS, () => {
      this.cancelDismissal = null;
      this.emit((h) => h.dismiss());
    });
  }
}
