// `/diag/state` connections.tts → the voice state every surface shows.
import i18next, { tKey } from '../i18n';
import type { VisualStateKey } from './states';
import type { Health } from './system';
import type { VoiceNoVoiceCode, VoiceNotConfiguredCode, VoiceResultCode } from './voiceReasons.generated';
import type { WireVoice } from './wire';

export type Voice = Health['voice'];
export type VoiceState = Voice['state'];

/** unloaded: /diag/state's flag that Breeze gave the graphics card to local motion generation, read as the reason `unloaded`. */
export function voiceState(tts: WireVoice & { unloaded?: boolean }): Voice {
  return { state: tts.state, retryAfterS: tts.retry_after_s, reason: tts.unloaded ? UNLOADED : tts.reason };
}

const UNLOADED = 'unloaded';

const TEXT = {
  unknown: 'domain:voice.state.unknown',
  probing: 'domain:voice.state.probing',
  ready: 'common:status.ready',
  cold: 'domain:voice.state.cold',
  unreachable: 'common:status.cantConnect',
  off: 'common:status.notSetUp',
} as const satisfies Record<VoiceState, string>;

const stateText = (state: VoiceState): string => i18next.t(TEXT[state]);

type ResultKey = 'connectionLost' | 'timeout' | 'badStream' | 'emptyStream' | 'http401' | 'http503' | 'startFailed'
  | 'secretStoreUnavailable' | 'baseFailed' | 'noModel' | 'noVoice' | 'noApiVoice' | 'noOpenaiVoice' | 'noReference'
  | 'languageUnsupported' | 'pluginOff' | 'syncNoAddress' | 'gsvEngineMissing' | 'breezeEngineMissing' | 'breezeModelAbsent'
  | 'gsvNoAddress' | 'openaiNoAddress' | 'breezeNoAddress';

const resultText = (key: ResultKey): string => i18next.t(`domain:voice.result.${key}`);

/** Why agentd runs text only (protocol/voice/reasons.json no_voice). */
const NO_VOICE = {
  'unsupported:no_model': 'noModel',
  'unsupported:no_voice': 'noVoice',
  'unsupported:no_api_voice': 'noApiVoice',
  'unsupported:no_openai_voice': 'noOpenaiVoice',
  'unsupported:no_reference': 'noReference',
  'unsupported:language_unsupported': 'languageUnsupported',
} as const satisfies Record<VoiceNoVoiceCode, ResultKey>;

/** tts last result and provider failure codes (protocol/voice/reasons.json results). */
const RESULT = {
  connection_lost: 'connectionLost',
  unreachable: 'unreachable',
  timeout: 'timeout',
  bad_stream: 'badStream',
  empty_stream: 'emptyStream',
  http_401: 'http401',
  http_503: 'http503',
  start_failed: 'startFailed',
  secret_store_unavailable: 'secretStoreUnavailable',
  base_failed: 'baseFailed',
  plugin_off: 'pluginOff',
  breeze_model_absent: 'breezeModelAbsent',
} as const satisfies Record<VoiceResultCode, ResultKey | 'unreachable'>;

const TTS_RESULT: Readonly<Record<string, ResultKey | 'unreachable'>> = { ...RESULT, ...NO_VOICE };

/** Why no voice interface is set up (protocol/voice/reasons.json not_configured). */
const NOT_CONFIGURED = {
  not_configured: 'syncNoAddress',
  'not_configured:gsv_cpp': 'gsvEngineMissing',
  'not_configured:gsv_api': 'gsvNoAddress',
  'not_configured:openai_speech': 'openaiNoAddress',
  'not_configured:breeze_cpp': 'breezeEngineMissing',
  'not_configured:breeze_api': 'breezeNoAddress',
} as const satisfies Record<VoiceNotConfiguredCode, ResultKey>;

/** Why agentd runs text only though the voice plug-in is on: said as 不支持：<why>. */
const UNSUPPORTED: Readonly<Record<string, ResultKey>> = { ...NO_VOICE, ...NOT_CONFIGURED };

/** Why a character cannot be read out, as 不支持 says it; null for a reason that is not a refusal. */
export const voiceUnsupported = (reason: string): string | null => {
  const key = UNSUPPORTED[reason];
  return key ? resultText(key) : null;
};
/** Voice reasons with a variable tail, by prefix, the more specific first; read as `diag:cap.reasonPrefix.<key>` here and on the diag page. */
export const VOICE_REASON_PREFIX = [
  ['not_configured:', 'notConfigured'],
  ['unsupported:', 'unsupported'],
  ['ensure:', 'ensure'],
  ['probe:base_not_ready', 'baseNotReady'],
  ['probe:engine_failed', 'engineFailed'],
  ['probe:engine_unresponsive', 'engineUnresponsive'],
  ['probe:', 'probe'],
  ['engine_failed', 'engineFailed'],
  ['base_absent', 'baseAbsent'],
  ['base_downloading', 'baseDownloading'],
  ['base_failed', 'baseFailed'],
] as const;

/** speech.py also reports `http_<status>` when the TTS answers with an error; the startup probe's reason is `probe:<code>`. */
export const ttsText = (code: string): string => {
  const missing = /^base_failed:import_missing:(\d+)$/.exec(code)?.[1];
  if (missing) return i18next.t('domain:voice.result.missingBase', { count: Number(missing) });
  const c = code.startsWith('probe:') ? code.slice(6) : code.startsWith('base_failed:') ? 'base_failed' : code;
  if (c === 'base_absent') return i18next.t('domain:voice.baseAbsent');
  if (c === 'base_downloading') return i18next.t('domain:voice.baseDownloading');
  const key = TTS_RESULT[c];
  if (key === 'unreachable') return stateText('unreachable');
  if (key) return resultText(key);
  if (/^http_\d+$/.test(c)) return i18next.t('domain:voice.result.httpStatus', { status: c.slice(5) });
  const prefix = VOICE_REASON_PREFIX.find(([p]) => code.startsWith(p))?.[1];
  return prefix ? i18next.t(`diag:cap.reasonPrefix.${prefix}`) : i18next.t('domain:voice.result.other');
};

type SourceKey = 'gsvBuiltIn' | 'breezeBuiltIn' | 'breeze' | 'breezeService' | 'gsv' | 'openai' | 'sync';

const SOURCE: Partial<Record<WireVoice['provider'], SourceKey>> = {
  'local-gsv': 'gsvBuiltIn',
  'gsv-api': 'gsv',
  'openai-speech': 'openai',
  'remote-ws': 'sync',
  'local-breeze': 'breezeBuiltIn',
  'breeze-api': 'breezeService',
};

const sourceText = (key: SourceKey): string => i18next.t(`domain:voice.source.${key}`);

/** The label of agentd's voice `provider`; null for none. */
export function voiceSource(provider: WireVoice['provider']): string | null {
  const key = SOURCE[provider];
  return key ? sourceText(key) : null;
}

/** The `voice_provider` setting's values and their names, read in the display language. */
export const VOICE_PROVIDERS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'gsv_cpp', get label() { return sourceText('gsvBuiltIn'); } },
  { value: 'breeze_cpp', get label() { return sourceText('breezeBuiltIn'); } },
  { value: 'breeze_api', get label() { return sourceText('breezeService'); } },
  { value: 'gsv_api', get label() { return sourceText('gsv'); } },
  { value: 'openai_speech', get label() { return sourceText('openai'); } },
  { value: 'gsv_remote', get label() { return sourceText('sync'); } },
];

export type VoiceInterface = 'breeze' | 'gsv' | 'openai' | 'sync';

/** The engines the user picks between; Breeze runs built in (breeze_cpp) or on a Breeze 服务 (breeze_api), the GPT-SoVITS one built in
 *  (gsv_cpp) or as a service (gsv_api). */
export const VOICE_INTERFACES: ReadonlyArray<{ readonly value: VoiceInterface; readonly label: string }> = [
  { value: 'breeze', get label() { return sourceText('breeze'); } },
  { value: 'gsv', get label() { return sourceText('gsv'); } },
  { value: 'openai', get label() { return sourceText('openai'); } },
  { value: 'sync', get label() { return sourceText('sync'); } },
];

/** The interface a `voice_provider` value speaks through; null for an unknown value. */
export function voiceInterface(provider: unknown): VoiceInterface | null {
  if (provider === 'breeze_cpp' || provider === 'breeze_api') return 'breeze';
  if (provider === 'gsv_cpp' || provider === 'gsv_api') return 'gsv';
  if (provider === 'openai_speech') return 'openai';
  if (provider === 'gsv_remote') return 'sync';
  return null;
}

/** Reasons with words of their own, in the state they come with (any state when none is given), for voiceText, voiceShort and the lamp. */
const REASONS: Readonly<Record<string, { state?: VoiceState; tone: VisualStateKey; text: string; short: string }>> = {
  [UNLOADED]: { tone: 'waiting', text: 'domain:voice.unloaded', short: 'domain:voice.short.unloaded' },
  base_absent: { state: 'cold', tone: 'waiting', text: 'domain:voice.baseAbsent', short: 'domain:voice.short.baseAbsent' },
  base_downloading: { state: 'cold', tone: 'waiting', text: 'domain:voice.baseDownloading', short: 'domain:voice.short.baseDownloading' },
  breeze_model_absent: { state: 'off', tone: 'waiting', text: 'domain:voice.result.breezeModelAbsent', short: 'domain:voice.short.breezeModelAbsent' },
  plugin_off: { state: 'off', tone: 'stopped', text: 'domain:voice.result.pluginOff', short: 'common:status.off' },
};

const reasonOf = (state: VoiceState, reason: string | null | undefined) => {
  const r = reason ? REASONS[reason] : undefined;
  return r && (!r.state || r.state === state) ? r : null;
};

/** The synthesis' lamp: ready or cold is ok, a probe, the base model, absent or downloading, or Breeze's absent model waits,
 *  anything that keeps it silent is broken. */
export function voiceLamp(v: Voice, retryLeft: number | null): [VisualStateKey, string] {
  const r = reasonOf(v.state, v.reason);
  const tone = r ? r.tone : v.state === 'ready' || v.state === 'cold' ? 'ok' : v.state === 'unknown' || v.state === 'probing' ? 'waiting' : 'broken';
  // A voice off without a reason was never set up: no service address.
  const why = tone === 'broken' && v.state === 'off' ? voiceUnsupported(v.reason ?? 'not_configured') : null;
  if (why) return [tone, i18next.t('domain:voice.unsupported', { why })];
  return [tone, voiceText(v.state === 'unknown' ? 'probing' : v.state, retryLeft, v.reason)];
}

/** Whether voiceLamp says of `v` only that the cause is unknown. */
export function voiceCauseUnknown(v: Voice): boolean {
  if (!v.reason || reasonOf(v.state, v.reason)) return false;
  const told = v.state === 'unreachable' || (v.state === 'off' && v.reason !== 'not_configured' && !voiceUnsupported(v.reason));
  return told && ttsText(v.reason) === i18next.t('domain:voice.result.other');
}

/** Whether a reply is read out: 会出声 │ <provider> when it is, else the synthesis' own lamp. */
export function voiceVerdict(v: Voice, provider: WireVoice['provider'] | null, retryLeft: number | null): [VisualStateKey, string] {
  const [tone, text] = voiceLamp(v, retryLeft);
  if (tone !== 'ok') return [tone, text];
  const name = provider && voiceSource(provider);
  return ['ok', name ? i18next.t('domain:voice.speaksVia', { name }) : i18next.t('domain:voice.speaks')];
}

/** The state's label with agentd's reason: an off voice that was configured failed to start, one the character or the plug-in
 *  rules out says so, an unreachable one says what failed and the whole seconds left until a retry. */
export function voiceText(state: VoiceState, retryLeft: number | null, reason?: string | null): string {
  const r = reasonOf(state, reason);
  if (r) return tKey(r.text);
  if (state === 'off') {
    if (!reason || reason === 'not_configured') return stateText('off');
    const why = voiceUnsupported(reason);
    return why ? i18next.t('domain:voice.unsupported', { why }) : i18next.t('domain:voice.startFailed', { why: ttsText(reason) });
  }
  if (state !== 'unreachable') return stateText(state);
  const said = reason ? ttsText(reason) : null;
  const why = said === stateText('unreachable') ? i18next.t('domain:voice.noAnswer') : said;
  const text = why ? i18next.t('domain:voice.unreachableBecause', { why }) : stateText('unreachable');
  return retryLeft != null && retryLeft > 0 ? i18next.t('domain:voice.retryIn', { text, count: Math.ceil(retryLeft) }) : text;
}

const SHORT = {
  unknown: 'domain:voice.state.probing',
  probing: 'domain:voice.state.probing',
  ready: 'common:status.ready',
  cold: 'domain:voice.short.cold',
  unreachable: 'common:status.cantConnect',
  off: 'common:status.notSetUp',
} as const satisfies Record<VoiceState, string>;

/** The state in a word or two for a one-line status cell; an off voice that was configured is 启动失败, one ruled out 不支持. */
export function voiceShort(state: VoiceState, reason?: string | null): string {
  const r = reasonOf(state, reason);
  if (r) return tKey(r.short);
  if (state === 'off' && reason && UNSUPPORTED[reason] && reason !== 'not_configured') return i18next.t('domain:voice.short.unsupported');
  return state === 'off' && reason && reason !== 'not_configured' ? i18next.t('domain:voice.short.startFailed') : i18next.t(SHORT[state]);
}

/** 2.6 GB, or whole MB under 1 GB. */
export const downloadSize = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

