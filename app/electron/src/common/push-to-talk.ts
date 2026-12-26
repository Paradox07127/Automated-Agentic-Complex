// 按住说话 over the platform helper: the helper registers the hot key and
// sends ptt.down and ptt.up, this has agentd hold her voice, records with the shared Recorder (asking before speech.fetch, on
// Windows agentd, downloads its model), barges in once the user speaks, keeps the recording hint and hands the transcript to
// agentd's POST /say.
import type { AttentionSample } from './attention.ts';
import type { AgentdApi } from './c6.ts';
import { postSay } from './desktop-say.ts';
import { i18n } from './i18n.ts';
import { oneOf, parseJson } from './json.ts';
import { Recorder, type SpeechModel, type StartFailure, type TakeSink } from './recorder.ts';
import { canonicalHotkey, hotkeyCaps } from './settings.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';
import type { HelperOp, HelperResults } from './ops.generated.ts';

export interface HelperError { code: string; message: string; retryable?: boolean }
export type HelperFailure = { ok: false; error: HelperError };
/** A helper reply to op as `HelperSupervisor.request` gives it: its result fits op's in ops.json, checked on arrival. */
export type HelperAnswer<K extends HelperOp> = { ok: true; result: HelperResults[K] } | HelperFailure;
/** The platform helper as its users ask it (`HelperSupervisor.request`). */
export interface HelperPort {
  request<K extends HelperOp>(op: K, params?: Record<string, unknown>, signal?: AbortSignal, watcher?: string): Promise<HelperAnswer<K>>;
}

/** `downloadAsk` is the recognition model's `speech.model` answer: its
 *  size in bytes (null when the system decides it) and where it comes from (a host, or `apple`). */
export type VoiceHint =
  | { kind: 'listening' }
  | { kind: 'downloadAsk'; bytes: number | null; source: string }
  | { kind: 'downloading'; fraction: number; receivedMB: number; totalMB: number }
  | { kind: 'downloaded' }
  | { kind: 'downloadFailed'; reason: string }
  | { kind: 'sent'; text: string }
  | { kind: 'discarded'; reason: string }
  | { kind: 'micDenied' };

/** The recording hint's words for `key`. */
const words = (key: 'tooShort' | 'nothingHeard' | 'notSent' | 'micAllowed' | 'recognitionFailed' | 'notStarted' | 'micLost' | 'micDenied'
  | 'modelNeeded' | 'downloading' | 'unavailable' | 'busy' | 'stopped') => i18n.t(`appCommon:pushToTalk.hint.${key}`);

/** Why a press recorded nothing. */
function startFailed(why: StartFailure | null): string {
  switch (why) {
    case 'mic_allowed': return words('micAllowed');
    case 'permission_denied': return words('micDenied');
    case 'model_missing': return words('modelNeeded');
    case 'model_downloading': return words('downloading');
    case 'mic_busy': case 'no_audio_device': case 'locale_unsupported': case 'asr_unavailable': return i18n.t(`appCommon:pushToTalk.startFailed.${why}`);
    default: return words('notStarted');
  }
}

/** What a recording without words to send shows. */
const stopFailed = { recognition_failed: () => words('recognitionFailed'), nothing_heard: () => words('nothingHeard') };

/** C12 `speech.fetch` errors with words of their own. */
const FETCH_FAILED = ['download_failed', 'locale_unsupported'] as const;

/** Right Option alone counts as push-to-talk once held this long. */
const PRESS_WINDOW_MS = 150;
/** How long after the press the microphone waits for the press's own language read before it opens in the last one read. */
const LOCALE_WAIT_MS = 150;
/** How long the sent or discarded hint stays. */
const RESULT_LINGER_MS = 1500;
/** A shorter hold of the key is discarded as too short; of a button on a page it listens on. */
const MIN_HOLD_MS = 300;
/** How long the microphone waits for agentd to hold her voice, which it would record from the loudspeakers. */
const HOLD_WAIT_MS = 100;
/** The longest take of a button on a page. */
const MAX_TAKE_MS = 120_000;
/** agentd ends a hold of her voice 10 s after it was last asked for. */
const HOLD_RENEW_MS = 4000;
/** Minimum gap between a recording's chat prewarm requests. */
const PREWARM_COOLDOWN_MS = 30_000;
/** How often agentd's download of the recognition model is read. */
const MODEL_POLL_MS = 500;

/** The ops push-to-talk calls on the hot key, the model and the microphone. The Mac helper leaves out the microphone and the
 *  model below macOS 26: voice is then off, and no key is registered. */
const NEEDED_OPS = ['ptt.register', 'ptt.unregister', 'speech.model', 'mic.start', 'mic.pause', 'mic.stop'];

/** The helper connection's own failures: they do not say which key the helper holds. */
export const UNSURE = ['helper_timeout', 'protocol_error', 'helper_exited'] as const;

export type SharedVoicePress = (action: 'start' | 'stop' | 'discard', cancelled?: () => void) => void;
interface PushToTalkPorts {
  /** Where this press's words go instead of /say, while a collaboration runs. */
  sharedVoice(): SharedVoicePress | null;
  /** The take of 说话 on her hover buttons ended, or none began. */
  onDockEnd(): void;
  /** `hello` is the running helper's last hello answer, null while none runs. */
  helper: HelperPort & { readonly hello: Record<string, unknown> | null };
  agentd: AgentdApi['text'];
  chatOn(): boolean;
  /** C3 `stop_speech` with reason `barge_in`. */
  stopSpeech(turnGeneration?: number): void;
  /** Every change of the recording hint; null is none shown. */
  onHint(hint: VoiceHint | null): void;
  /** The microphone opened or closed, for this or the collaboration bar. */
  onRecording(): void;
  /** Read on every press, which its recording is sent only in: a locale identifier such as zh-CN. Never rejects. */
  locale(): Promise<string>;
  /** Read on every press: config.json `mic_device`, a C12 `mic.devices` id; empty records the system's default input. */
  micDevice(): string;
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /** A system notification, as quick input posts for a refused key. */
  notify(title: string, body: string): void;
  /** The helper refused a saved key with error `code`: config.json goes back to `kept`, the key it still holds, and the settings
   *  page reads again. */
  refused(kept: string | null, code: string): void;
  /** config.json's `voice_hotkey` now; a refusal hands `refused` the key to write back only while this is still the refused key. */
  savedHotkey(): unknown;
  /** Esc as a global hot key while a take listens on: `hold` takes it with what a press does, `release` gives it back. */
  escape: { hold(pressed: () => void): void; release(): void };
  /** Asked once at each press (voiceFrontWindow): the window in front then, which its `/say` names as `look_window`; null
   *  names none. */
  frontWindow(): Promise<LookWindow | null>;
  platform: ShellPlatform;
}

/** A page's web contents, as far as a press watches its document end. */
interface TalkPage {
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

const LOCALES = new Map([['zh-Hans', 'zh-CN'], ['en', 'en-US'], ['ja', 'ja-JP']]);

/** The locale of the reply language; without one (`auto`, `harness`) the display language's. */
function speechLocale(replyLanguage: string | null, uiLanguage: UiLanguage): string {
  return LOCALES.get(replyLanguage ?? uiLanguage) ?? LOCALES.get(uiLanguage)!;
}

/** speechLocale of `GET /state` `listen_language`: a picked reply language, or under `auto` the one the user keeps typing in.
 *  `harness` (null) and no answer take the display language. */
export async function replyLocale(agentd: AgentdApi['json'], uiLanguage: UiLanguage): Promise<string> {
  let language: unknown = null;
  try {
    const reply = await agentd('GET', '/state');
    if (reply.status === 200) language = reply.body?.listen_language;
  } catch { /* agentd down: the system's language */ }
  return speechLocale(typeof language === 'string' ? language : null, uiLanguage);
}

/** The short recovery for a role runtime's `code`; null for any other code. */
function shortRecovery(code: string, runtime: string | null): string | null {
  if (code === 'native_login_required' && runtime === 'codex') return i18n.t('appCommon:pushToTalk.recovery.codexLogin');
  if (code === 'native_login_required' && runtime === 'claude') return i18n.t('appCommon:pushToTalk.recovery.claudeLogin');
  if (code === 'local_runtime_missing') return i18n.t('appCommon:pushToTalk.recovery.runtimeMissing');
  if (code === 'runtime_protocol_unavailable' || code === 'runtime_version_not_verified') return i18n.t('appCommon:pushToTalk.recovery.protocolUnavailable');
  return null;
}

const REJECTED = ['no_llm', 'invalid_text', 'no_pending_approval', 'ambiguous_approval',
  'no_task', 'ambiguous_task', 'shutting_down'] as const;

/** What a `/say` refusal shows; `runtime` is the role runtime a 503 names. */
export function rejectedHint(error: string, runtime: string | null): string {
  return shortRecovery(error, runtime) ?? (oneOf(REJECTED, error) ? i18n.t(`appCommon:pushToTalk.rejected.${error}`) : words('notSent'));
}

/** What a dictation gives its box: the words, empty when the user dropped them, or why there are none. */
export type Heard = { text: string } | { why: string };
type Box = ((heard: Heard) => void) | null;

/** `typing` is a hold that turned out to be Option typing. */
type Phase = 'idle' | 'collaboration' | 'confirming' | 'typing' | 'starting' | 'recording' | 'stopping';

/** The hold key as the helper has it. */
interface HelperKey {
  /** The name it has registered, null for none; undefined after a ptt.register reply that did not say (UNSURE), and the next sync
   *  registers again. */
  held: string | null | undefined;
  /** The last name it did not register, with its error code; `inRun`: this run of the helper refused it outright, and is not
   *  asked for it again. */
  refusal: { name: string; code: string; inRun: boolean } | null;
}

export class PushToTalk {
  private readonly ports: PushToTalkPorts;
  /** The Windows recogniser hears Chinese, English and Japanese alike: no locale is read, and no words are dropped for theirs. */
  private get anyLanguage(): boolean { return this.ports.platform === 'windows'; }
  /** The hot key's config.json name; null is no hold key, though 说话 still records. */
  private name: string | null;
  private agentdRunning = false;
  /** A helper runs and its `hello.ops` holds every op of NEEDED_OPS. */
  private helperCapable = false;
  /** A new object once the helper goes, which drops its registration. */
  private key: HelperKey = { held: null, refusal: null };
  private registering: Promise<void> = Promise.resolve();
  private unregistering = false;
  /** A transcript can still be waiting for the front window after its press ended. */
  private voiceRun = 0;
  /** A hot key is being recorded: the helper holds no key. */
  private paused = false;
  private phase: Phase = 'idle';
  private pressedAt = 0;
  /** The window in front at the press. */
  private pressedOn: Promise<LookWindow | null> = Promise.resolve(null);
  /** When the press passed its window. */
  private startedAt = 0;
  /** Set once the key is let go after the press. */
  private releasedAt: number | null = null;
  /** The speech locale read at the press, which its recording takes; null when the press read none or it was invalidated. */
  private pressLocale: Promise<string> | null = null;
  /** The read under way; null once it answered or was invalidated. */
  private localeRefresh: Promise<string> | null = null;
  /** The locale the last read gave since agentd started or the locale was invalidated; null while none did. */
  private lastLocale: string | null = null;
  /** Whether the press's own read named the locale its microphone opened in. */
  private inPressLanguage: Promise<boolean> = Promise.resolve(true);
  /** The hold of her voice, the barge-in and `/say`, each sent after the one before is answered. */
  private asks: Promise<unknown> = Promise.resolve();
  /** Stops asking for the hold of her voice again; null while she is not held. */
  private endRenewal: (() => void) | null = null;
  /** Unix ms from which this press's recording is without her voice; speech from before may be hers. */
  private silentAt = Infinity;
  /** This press has stopped her. */
  private barged = false;
  /** The locale and size of the model the ask shows. */
  private asked: { locale: string; bytes: number | null } | null = null;
  /** The speech.fetch session downloading the model and its cancel; null while none runs. */
  private fetching: { session: string; abort: AbortController } | null = null;
  /** The key is down, from `ptt.down` until it is let go or can no longer be. */
  held = false;
  private share: SharedVoicePress | null = null;
  private fetches = 0;
  /** Unix ms of the last recording's prewarm request; reset when agentd stops. */
  private lastPrewarmAt = -Infinity;
  private cancelConfirm: (() => void) | null = null;
  private cancelDismissal: (() => void) | null = null;
  /** The press is of a button on `page`. */
  private onPage = false;
  private page: TalkPage | null = null;
  /** The recording ends without /say: with this hint, or '' for none. */
  private dropAs: string | null = null;
  /** The input box waiting for this take's words; null for a take that goes to /say. */
  private box: Box = null;
  /** Stops the watch over `page` and MAX_TAKE_MS. */
  private unwatch: () => void = () => {};
  private hint: VoiceHint | null = null;
  /** Shared with the collaboration bar. */
  readonly recorder: Recorder;
  private readonly sink: TakeSink = {
    heard: (began) => { if (began >= this.silentAt) this.bargeIn(); },
    silence: (heard) => {
      if (heard) this.released();
      else this.drop(words('nothingHeard'), 'nothing heard');
    },
    lost: () => this.drop(words('micLost'), 'mic_lost'),
  };

  /** `name`: config.json `voice_hotkey` at launch. */
  constructor(name: string, ports: PushToTalkPorts) {
    this.ports = ports;
    this.name = canonicalHotkey(name, ports.platform, true) === null ? null : name;
    if (this.name === null) ports.log(`VOICE bad_hotkey ${name}`);
    this.recorder = new Recorder({ helper: ports.helper, locale: this.anyLanguage ? 'zh-CN' : null, device: () => ports.micDevice(), downloading: () => this.fetching !== null,
      offer: (locale, model) => this.offerModel(locale, model), changed: () => ports.onRecording(), log: (line) => ports.log(line) });
  }

  /** The name the helper refused (another program holds it, or no grant for right Option); null otherwise. */
  get failedHotkey(): string | null { return this.key.refusal?.name ?? null; }
  /** The helper's error code for `failedHotkey`; null with it. */
  get failedCode(): string | null { return this.key.refusal?.code ?? null; }

  /** The user speaks to her: the key is down, or a take the user pressed for or speaks in runs. */
  get speaking(): boolean { return this.held || this.recorder.speaking; }

  /** `desktop.onState`'s `pips.voice`: off while 说话 would do nothing (agentd not running with voice, or no capable helper).
   *  A refused or cleared key leaves it on: 说话 records without the key, and `failedHotkey` tells of a refusal. */
  get voice(): 'off' | 'on' | 'denied' {
    if (!this.agentdRunning || !this.helperCapable) return 'off';
    return this.recorder.mic === 'denied' ? 'denied' : 'on';
  }

  /** The helper said hello (true) or went (false); its registration goes with it. */
  helper(running: boolean): void {
    const ops = this.ports.helper.hello?.ops;
    this.helperCapable = running && Array.isArray(ops) && NEEDED_OPS.every((op) => ops.includes(op));
    if (!running) {
      this.key = { held: null, refusal: this.key.refusal && { ...this.key.refusal, inRun: false } };
      this.recorder.helperGone();
      this.dropAsk();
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
      this.invalidateLocale();
      this.lastPrewarmAt = -Infinity;
      this.voiceRun++;
      this.dropAsk();
      // A recording of 按一下说话 or 说话 ends without /say, and before the hot key's unregistering could send it.
      const spoken = this.phase === 'stopping' && this.dropAs === null && this.box === null;
      if (this.phase !== 'idle') this.drop(spoken ? words('notSent') : '', 'dropped: voice off');
    }
    this.sync();
  }

  /** Drops the reply locale read so far, so a recording not yet started reads it again. */
  private invalidateLocale(): void {
    this.pressLocale = null;
    this.localeRefresh = null;
    this.lastLocale = null;
  }

  /** Invalidates the reply locale and starts reading it again while agentd runs, for a press to join. */
  refreshLocale(): void {
    this.invalidateLocale();
    if (this.agentdRunning && !this.anyLanguage) void this.resolveLocale();
  }

  /** Empty drops the hold key; a name that is no hot key keeps the current one. */
  hotkeySaved(name: string): void {
    if (name === '') {
      this.name = null;
      this.ports.log('VOICE hotkey cleared');
    } else if (canonicalHotkey(name, this.ports.platform, true) === null) {
      return this.ports.log(`VOICE bad_hotkey ${name}`);
    } else {
      this.name = name;
      this.key.refusal = null;
      this.ports.log(`VOICE hotkey_updated ${name}`);
    }
    this.sync();
  }

  /** While a hot key is recorded (`on`) the helper lets the key go, so that pressing it reaches the recording; `on` false
   *  registers the name saved by then. */
  pause(on: boolean): void {
    if (on === this.paused) return;
    this.paused = on;
    this.sync();
  }

  /** 说话 on her hover buttons. */
  talk(phase: PressPhase, page: TalkPage | null): void {
    if (!this.button(phase, page)) this.ports.onDockEnd();
  }

  /** The microphone inside an input box: its take goes to the box alone, never to /say, the collaboration bar or a voice card
   *  without a button. The `down` that began a take resolves once it ends, any other phase at once and empty; never rejects. */
  dictate(phase: PressPhase, page: TalkPage | null): Promise<Heard> {
    return new Promise((resolve) => {
      if (phase === 'down' && !this.runsOn(page)) return void this.button(phase, page, { box: resolve });
      this.button(phase, page);
      resolve({ text: '' });
    });
  }

  /** The one rule of every microphone button on a page: held for MIN_HOLD_MS or longer, its release ends the take; let go
   *  sooner, the take listens on until the helper's silence, another press or Esc, and none is longer than MAX_TAKE_MS. The
   *  words go to `box`, the collaboration bar behind `share`, or where the hot key's go. False when a press began nothing. */
  button(phase: PressPhase, page: TalkPage | null, to: { box?: Box; share?: SharedVoicePress } = {}): boolean {
    if (!this.runsOn(page)) return phase !== 'down' || this.press(page, to.box ?? null, to.share ?? null);
    if (phase !== 'up') this.released();
    else if (this.recorder.keep === 'button') {
      if (this.ports.now() - this.pressedAt < MIN_HOLD_MS) this.listen();
      else this.released();
    }
    return true;
  }

  private runsOn(page: TalkPage | null): boolean { return this.onPage && this.page === page; }

  /** Nothing holds the take open from here on. */
  private listen(): void {
    this.recorder.keep = 'listening';
    this.ports.escape.hold(() => {
      if (!this.share) this.bargeIn();
      if (this.box !== null) this.answer({ text: '' });
      this.drop('', 'cancelled');
    });
  }

  /** Ends unsent when `page` closes, loads another document or crashes. */
  private press(page: TalkPage | null, box: Box, share: SharedVoicePress | null): boolean {
    if (!this.agentdRunning || !this.helperCapable || this.phase !== 'idle') {
      this.ports.log('VOICE talk unavailable');
      box?.({ why: this.agentdRunning && this.helperCapable ? words('busy') : words('unavailable') });
      return false;
    }
    this.onPage = true;
    this.page = page;
    this.recorder.keep = 'button';
    this.held = true;
    this.box = box;
    this.startPress(share);
    const endLimit = this.ports.after(MAX_TAKE_MS, () => this.released());
    const gone = () => this.drop('', 'dropped: page gone');
    const navigated = (d: { isMainFrame: boolean; isSameDocument: boolean }) => { if (d.isMainFrame && !d.isSameDocument) gone(); };
    page?.on('destroyed', gone);
    page?.on('render-process-gone', gone);
    page?.on('did-start-navigation', navigated);
    this.unwatch = () => {
      endLimit();
      page?.off('destroyed', gone);
      page?.off('render-process-gone', gone);
      page?.off('did-start-navigation', navigated);
    };
    void this.begin();
    if (page?.isDestroyed()) gone();
    return true;
  }

  private answer(heard: Heard): void {
    const box = this.box;
    this.box = null;
    box?.(heard);
  }

  /** 按一下说话's key: listens at once; while a take listens, ends it. */
  tap(): void {
    if (!this.agentdRunning || !this.helperCapable) return this.ports.log('VOICE tap unavailable');
    if (this.recorder.keep === 'listening') return this.released();
    if (this.phase !== 'idle') return this.ports.log('VOICE tap busy');
    this.held = true;
    this.startPress();
    this.listen();
    void this.begin();
  }

  /** Ends the press without /say, showing `hint` ('' shows none). */
  private drop(hint: string, why: string): void {
    this.ports.log(`VOICE ${why}`);
    this.dropAs = hint;
    this.released();
  }

  /** Downloads the recognition model: null once it is there, else the error code. On Windows agentd does it, and goes on
   *  from what an earlier try left. */
  private async fetchModel(fetching: { session: string; abort: AbortController }, locale: string): Promise<string | null> {
    if (this.ports.platform === 'mac') {
      const reply = await this.ports.helper.request('speech.fetch', { session: fetching.session, locale }, fetching.abort.signal);
      return reply.ok ? null : reply.error.code;
    }
    const model = async (method: string, path = '') => asObject(parseJson((await this.ports.agentd(method, `/recognizer/model${path}`)).body));
    try {
      let now = await model('POST', '/download');
      while (this.fetching === fetching && (now?.state === 'downloading' || now?.state === 'verifying')) {
        if (typeof now.bytes_done === 'number' && typeof now.bytes_total === 'number') {
          this.show({ kind: 'downloading', fraction: now.bytes_done / now.bytes_total, receivedMB: now.bytes_done / 1e6,
            totalMB: now.bytes_total / 1e6 });
        }
        await new Promise<void>((resolve) => { this.ports.after(MODEL_POLL_MS, resolve); });
        now = await model('GET');
      }
      if (this.fetching === null) await model('POST', '/cancel');
      return now?.state === 'ready' ? null : now?.reason === 'disk_space' ? 'disk_space' : 'download_failed';
    } catch (e) {
      this.ports.log(`VOICE model download: ${errorText(e)}`);
      return 'download_failed';
    }
  }

  /** 下载 or 重试 on the model's ask or failure: fetchModel for the locale asked about, the download hint while it runs,
   *  then the result. Nothing while one runs or no ask is shown. */
  async download(): Promise<void> {
    const asked = this.asked, shown = this.hint?.kind;
    if (this.fetching !== null || asked === null || (shown !== 'downloadAsk' && shown !== 'downloadFailed')) return;
    const fetching = { session: `ptt-${++this.fetches}`, abort: new AbortController() };
    this.fetching = fetching;
    this.ports.log('VOICE asset_download');
    this.show({ kind: 'downloading', fraction: 0, receivedMB: 0, totalMB: (asked.bytes ?? 0) / 1e6 });
    const code = await this.fetchModel(fetching, asked.locale);
    if (this.fetching !== fetching) return;
    this.fetching = null;
    this.cancelDismissal?.();
    if (code !== null) {
      this.ports.log(`VOICE failed model_download ${code}`);
      return this.show({ kind: 'downloadFailed', reason: code === 'disk_space' ? i18n.t('appCommon:cards.base.failures.disk_space')
        : oneOf(FETCH_FAILED, code) ? i18n.t(`appCommon:pushToTalk.fetchFailed.${code}`)
        : i18n.t('appCommon:downloadError') });
    }
    this.ports.log('VOICE model_fetched');
    this.recorder.readyLocale = asked.locale;
    this.asked = null;
    this.show({ kind: 'downloaded' });
    this.dismissLater();
  }

  /** A helper event. */
  event(name: string, data: Record<string, unknown>): void {
    // A keyboard release or modifier chord cannot finish a press from a different surface.
    if (name.startsWith('ptt.') && this.recorder.keep !== 'key') return;
    if (name === 'ptt.down') return this.pressed();
    if (name === 'ptt.up') return this.released();
    if (name === 'ptt.typed') return this.typed();
    if (name === 'speech.download' && this.fetching !== null && data.session === this.fetching.session && typeof data.fraction === 'number'
      && typeof data.completed === 'number' && typeof data.total === 'number') {
      // Read as bytes: the system's progress does not name its unit.
      return this.show({ kind: 'downloading', fraction: data.fraction, receivedMB: data.completed / 1e6, totalMB: data.total / 1e6 });
    }
    this.recorder.event(name, data);
  }

  /** Warms the chat session as a recording begins. */
  private prewarm(): void {
    const now = this.ports.now();
    if (!this.agentdRunning || now - this.lastPrewarmAt < PREWARM_COOLDOWN_MS || !this.ports.chatOn()) return;
    this.lastPrewarmAt = now;
    void this.ports.agentd('POST', '/chat/prewarm', {}).catch(() => {});
  }

  private sync(): void {
    this.registering = this.registering.then(() => this.register());
  }

  private get wantedKey(): string | null {
    return !this.paused && this.agentdRunning && this.helperCapable ? this.name : null;
  }

  /** The helper holds the wanted name, or none; a refused name leaves the key held before, as the helper does. A reply that
   *  does not say which key it holds marks the wanted name as not registered until a later sync registers it. Only the
   *  reply to the name still wanted changes it, its status or config.json. */
  private async register(): Promise<void> {
    const wanted = this.wantedKey;
    const { key } = this;
    if (key.held === wanted) return;
    // A missing grant is lifted in the system's settings, outside the app: a later sync asks again.
    if (key.refusal?.inRun && key.refusal.name === wanted && key.refusal.code !== 'permission_denied') return;
    if (wanted === null) {
      this.dropRelease();
      key.held = null;
      this.unregistering = true;
      await this.ports.helper.request('ptt.unregister');
      this.unregistering = false;
      return;
    }
    const reply = await this.ports.helper.request('ptt.register', { combo: wanted });
    if (key !== this.key) return;
    if (!reply.ok) {
      const code = reply.error.code, current = this.name === wanted;
      if (oneOf(UNSURE, code)) {
        // The helper may have swapped the key, and a swap sends no release of the old one.
        if (key.held !== null) this.dropRelease();
        key.held = undefined;
        if (current) {
          key.refusal = { name: wanted, code, inRun: false };
          this.ports.refused(null, code);
        }
        return this.ports.log(`VOICE hotkey_unsure ${wanted} code=${code}`);
      }
      if (!current) return this.ports.log(`VOICE hotkey_failed ${wanted} code=${code} superseded`);
      const kept = key.held ?? null, last = key.refusal?.name === wanted ? key.refusal : null;
      if (last === null && code === 'hotkey_taken') {
        const caps = (name: string) => hotkeyCaps(name, this.ports.platform);
        this.ports.notify(i18n.t('appCommon:hotkey.voiceTitle'), kept === null ? i18n.t('appCommon:hotkey.taken', { name: caps(wanted) })
          : i18n.t('settingsItems:messages.unregisteredHotkeyKept', { keys: caps(wanted), kept: caps(kept) }));
      }
      key.refusal = { name: wanted, code, inRun: true };
      if (kept !== null) this.name = kept;
      if (last?.inRun && last.code === code) return;
      this.ports.refused(this.ports.savedHotkey() === wanted ? kept : null, code);
      return this.ports.log(`VOICE hotkey_failed ${wanted} code=${code}`);
    }
    if (key.held !== null) this.dropRelease();
    key.held = wanted;
    key.refusal = null;
    const grants = await this.ports.helper.request('permissions.status', { kinds: ['microphone'] });
    if (grants.ok) this.recorder.mic = grants.result.microphone;
  }

  /** Only the registered key loses its release. Never submit a live utterance on a settings change; one already let go is still sent. */
  private dropRelease(): void {
    if (this.recorder.keep !== 'key') return;
    if (this.phase !== 'idle' && this.phase !== 'stopping') this.dropAs = '';
    this.released();
  }

  private pressed(): void {
    // Unregistering loses the release, even if the key is enabled again before the answer.
    if (!this.wantedKey || this.unregistering || this.dropAs !== null) return;
    this.held = true;
    // A press while the last one still records or starts to: its release was lost, so that recording goes unsent.
    if (this.phase === 'collaboration' || this.phase === 'recording' || (this.phase === 'starting' && this.releasedAt === null)) {
      return this.drop('', 'dropped: release lost');
    }
    if (this.phase !== 'idle') {
      // The key is held again, so the earlier release no longer counts.
      if (this.phase === 'starting') {
        this.recorder.pause(false);
        this.releasedAt = null;
      }
      return;
    }
    this.startPress();
    this.confirm();
  }

  /** A press from idle: confirming, with the shared voice and the window in front read now. */
  private startPress(share: SharedVoicePress | null = null): void {
    this.phase = 'confirming';
    this.pressedAt = this.ports.now();
    this.share = share ?? (this.box ? null : this.ports.sharedVoice());
    this.pressedOn = this.share || this.box ? Promise.resolve(null) : this.ports.frontWindow();
    this.releasedAt = null;
    this.barged = false;
    // Under auto a chat turn re-pins the reply language without any event here: read it at every press, which its recording is sent only in.
    this.pressLocale = !this.share && this.agentdRunning && !this.anyLanguage ? this.resolveLocale() : null;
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
    } else if (this.phase === 'starting' || this.phase === 'recording') this.drop('', 'dropped: typed');
  }

  /** The key the helper holds, which the saved name replaces only once it registers, is right Option or right Ctrl on its own. */
  private lone(): boolean {
    return /^right_/i.test(this.key.held ?? this.name ?? '');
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

  private async begin(): Promise<void> {
    this.startedAt = this.ports.now();
    if (this.share) {
      this.phase = 'collaboration';
      const press = this.share;
      press('start', () => {
        if (this.share !== press || this.phase !== 'collaboration') return;
        this.held = false;
        this.idle();
      });
      return;
    }
    this.phase = 'starting';
    return this.record();
  }

  /** Queued requests and retries belong to the run that heard the words. */
  private inRun(run: number): AgentdApi['text'] {
    return (...args) => run === this.voiceRun ? this.ports.agentd(...args) : Promise.resolve({ status: 0, body: '' });
  }

  private ask(path: '/speech/hold' | '/turn/cancel', body: object): Promise<{ status: number; body: string }> {
    const send = this.inRun(this.voiceRun);
    const answer = this.asks.then(() => send('POST', path, body)).catch(() => ({ status: 0, body: '' }));
    this.asks = answer;
    return answer;
  }

  /** Silences her while her turn goes on. agentd holds first: what the avatar then drops is spoken again. Without its hold
   *  that would be lost, so the press then ends her turn, as a short one does. Resolves once she is silent, or after
   *  HOLD_WAIT_MS. */
  private hold(): Promise<void> {
    const { pressedAt, voiceRun } = this;
    const renew = () => {
      this.endRenewal = this.ports.after(HOLD_RENEW_MS, renew);
      return this.ask('/speech/hold', { on: true });
    };
    this.silentAt = Infinity;
    const silent = renew().then(({ status }) => {
      if (voiceRun !== this.voiceRun || pressedAt !== this.pressedAt || this.endRenewal === null) return;
      if (status === 200) {
        this.ports.stopSpeech();
        this.silentAt = this.ports.now();
      } else this.bargeIn();
    });
    return this.within(HOLD_WAIT_MS, silent, undefined);
  }

  /** She says the cut clause again and goes on. Nothing once she was stopped. */
  private unhold(): void {
    if (this.endRenewal === null) return;
    this.endRenewal();
    this.endRenewal = null;
    void this.ask('/speech/hold', { on: false });
  }

  /** Stops her and ends her turn, once a press. */
  private bargeIn(): void {
    if (this.barged) return;
    this.barged = true;
    this.endRenewal?.();
    this.endRenewal = null;
    // After synthesis ends agentd has nothing left to cancel while the avatar still plays its buffer.
    this.ports.stopSpeech();
    const { voiceRun } = this;
    void this.ask('/turn/cancel', { reason: 'barge_in', speaking: this.speaking }).then(({ status, body }) => {
      if (voiceRun !== this.voiceRun) return;
      const generation = asObject(parseJson(body))?.generation;
      if (status !== 202) this.ports.log(`VOICE barge_in status=${status}`);
      // The avatar also drops queued speech older than the new generation.
      if (status === 202 && Number.isInteger(generation)) this.ports.stopSpeech(generation as number);
    });
  }

  /** `answer`, or `late` when it takes longer than `ms`. */
  private within<T>(ms: number, answer: Promise<T>, late: T): Promise<T> {
    return new Promise((resolve) => {
      const cancel = this.ports.after(ms, () => resolve(late));
      void answer.then((a) => {
        cancel();
        resolve(a);
      });
    });
  }

  private resolveLocale(): Promise<string> {
    if (this.localeRefresh !== null) return this.localeRefresh;
    const read = this.localeRefresh = this.ports.locale().then((locale) => {
      if (this.localeRefresh === read) {
        this.localeRefresh = null;
        this.lastLocale = locale;
      }
      return locale;
    });
    return read;
  }

  /** The locale the microphone opens in: a slow read gives way to the last locale read whose model is there, and stop() sends
   *  the words only if the read agrees. */
  private async openingLocale(): Promise<string> {
    const read = this.pressLocale ?? this.resolveLocale();
    const guess = this.lastLocale !== null && this.lastLocale === this.recorder.readyLocale ? this.lastLocale : null;
    const locale = guess === null ? await read : await this.within(Math.max(0, this.pressedAt + LOCALE_WAIT_MS - this.ports.now()), read, guess);
    this.inPressLanguage = read.then((l) => l === locale);
    return locale;
  }

  private async record(): Promise<void> {
    const run = this.voiceRun;
    // The download hint stays.
    if (this.box === null && this.recorder.mic === 'granted' && this.fetching === null) {
      this.cancelDismissal?.();
      this.show({ kind: 'listening' });
    }
    let prompted = false, box = null as Box;
    const why = await this.recorder.start(this.sink, { locale: () => this.openingLocale(), wanted: () => this.releasedAt === null,
      opening: () => this.hold(),
      prompting: () => {
        // The prompt outlasts the press, and a new press may begin meanwhile.
        this.idle();
        prompted = true;
        box = this.box;
        this.box = null;
      } });
    if (prompted) {
      // The new press keeps its hint, its recording and its box.
      if (this.phase !== 'idle' || this.voiceRun !== run) return box?.({ why: startFailed(why) });
      this.box = box;
    }
    if (why !== null && this.dropAs !== null) {
      const reason = this.dropAs;
      this.idle();
      return this.discarded(reason);
    }
    if (why === null) {
      this.phase = 'recording';
      if (this.box === null && this.hint?.kind !== 'listening') this.show({ kind: 'listening' });
      if (this.releasedAt !== null) return this.stop();
      this.prewarm();
    } else if (why === 'cancelled') {
      // Let go before the microphone opened: a quick tap, which records nothing.
      const { dropAs } = this;
      if (dropAs === null) this.bargeIn();
      this.idle();
      this.ports.log('VOICE discarded');
      this.discarded(dropAs ?? words('tooShort'));
    } else if (why === 'model_downloading' || why === 'model_missing') {
      this.idle();
      this.answer({ why: startFailed(why) });
    } else {
      this.idle();
      if (why !== 'permission_denied') return this.discarded(startFailed(why));
      this.ports.log('VOICE mic_denied');
      this.cancelDismissal?.();
      this.show({ kind: 'micDenied' });
      this.answer({ why: words('micDenied') });
      // Without a held key no release dismisses this hint.
      if (!this.held || prompted) this.dismissLater();
    }
  }

  private idle(): void {
    this.unhold();
    this.share = null;
    this.phase = 'idle';
    this.dropAs = null;
    if (this.recorder.keep === 'listening') this.ports.escape.release();
    if (this.recorder.keep !== 'key') this.held = false;
    this.recorder.keep = 'key';
    if (!this.onPage) return;
    this.unwatch();
    this.onPage = false;
    this.page = null;
    this.ports.onDockEnd();
  }

  private released(): void {
    this.held = false;
    if (this.onPage) this.ports.onDockEnd();
    switch (this.phase) {
      case 'collaboration':
        this.share?.(this.dropAs !== null ? 'discard' : 'stop');
        return this.idle();
      case 'confirming': {
        const sharing = !!this.share, { dropAs } = this;
        this.idle();
        this.cancelConfirm?.();
        this.cancelConfirm = null;
        if (sharing) return;
        // A tap alone stops her.
        if (dropAs === null && this.helperCapable) this.bargeIn();
        return this.discarded(dropAs ?? words('tooShort'));
      }
      case 'typing':
        this.idle();
        return;
      case 'starting':
        this.releasedAt ??= this.ports.now();
        if (this.dropAs === null) this.recorder.pause(true);
        else void this.recorder.cancel(this.sink);
        return;
      case 'recording':
        this.releasedAt = this.ports.now();
        void this.stop();
        return;
      case 'idle':
        if (this.hint?.kind === 'micDenied') this.dismissLater();
        return;
      case 'stopping':
        return;
    }
  }

  private async stop(): Promise<void> {
    this.phase = 'stopping';
    const { dropAs, inPressLanguage, voiceRun } = this;
    if (dropAs !== null) {
      await this.recorder.cancel(this.sink);
      this.idle();
      return this.discarded(dropAs);
    }
    const heard = await this.recorder.stop();
    // Esc can already have cleared the dictation box while the helper was finishing.
    if (this.dropAs !== null) {
      const reason = this.dropAs;
      this.idle();
      return this.discarded(reason);
    }
    const short = this.releasedAt! - this.pressedAt < MIN_HOLD_MS;
    if (short || 'text' in heard) this.bargeIn();
    const finalAt = this.ports.now(), releasedAt = this.releasedAt!;
    // A new press after idle() sets startedAt again.
    const startedAt = this.startedAt;
    this.idle();
    const unsent = short ? words('tooShort') : 'why' in heard ? stopFailed[heard.why]() : null;
    if (unsent !== null) {
      this.ports.log('VOICE discarded');
      return this.discarded(unsent);
    }
    const { text } = heard as { text: string };
    const { box } = this;
    this.box = null;
    const pressedAt = this.pressedAt, on = await this.pressedOn, language = await inPressLanguage;
    if (box !== null && voiceRun !== this.voiceRun) return box({ why: words('stopped') });
    if (!language) {
      this.ports.log('VOICE discarded: heard in another language');
      if (box !== null) return box({ why: words('recognitionFailed') });
      if (this.pressedAt !== pressedAt) return;
      this.show({ kind: 'discarded', reason: words('notSent') });
      return this.dismissLater();
    }
    if (box !== null) return box({ text });
    await this.asks;
    const { status, body } = await postSay(this.inRun(voiceRun), { text, source: 'voice',
      voice_timing: { pressed_ms: Math.round(startedAt), released_ms: Math.round(releasedAt), final_ms: Math.round(finalAt) },
      ...(on && { look_window: { window_id: on.windowId, pid: on.pid } }) });
    const sent = (status === 202 && typeof body?.line_id === 'string') || ((status === 200 || status === 202) && typeof body?.command === 'string');
    this.ports.log(`VOICE say chars=${[...text].length} status=${status}`);
    const error = typeof body?.error === 'string' ? body.error : '', runtime = typeof body?.runtime === 'string' ? body.runtime : null;
    const why = sent ? null : status === 0 ? words('notSent') : rejectedHint(error, runtime);
    // A new press during the request owns the hint now.
    if (this.pressedAt !== pressedAt) return;
    this.show(why === null ? { kind: 'sent', text } : { kind: 'discarded', reason: why });
    this.dismissLater();
  }

  /** The ask before a model's download, for the hot key and the collaboration bar; it stays until 下载, 以后再说 or voice going off. */
  private offerModel(locale: string, { bytes, source }: SpeechModel): void {
    this.asked = { locale, bytes };
    this.cancelDismissal?.();
    this.show({ kind: 'downloadAsk', bytes, source });
  }

  /** The model's ask, its download or its failure no longer holds, so 下载 on it does nothing. */
  private dropAsk(): void {
    this.asked = null;
    this.fetching?.abort.abort();
    this.fetching = null;
    if (this.hint !== null && ['downloadAsk', 'downloading', 'downloadFailed', 'listening'].includes(this.hint.kind)) this.show(null);
  }

  private show(hint: VoiceHint | null): void {
    this.hint = hint;
    this.ports.onHint(hint);
  }

  /** The press ended unsent: `why` for its box, else for a while as the hint; '' takes the hint away at once. */
  private discarded(why: string): void {
    if (this.box !== null) return this.answer({ why: why || words('stopped') });
    if (why === '') this.show(null);
    else {
      this.show({ kind: 'discarded', reason: why });
      this.dismissLater();
    }
  }

  private dismissLater(): void {
    this.cancelDismissal?.();
    this.cancelDismissal = this.ports.after(RESULT_LINGER_MS, () => {
      this.cancelDismissal = null;
      this.show(null);
    });
  }
}
