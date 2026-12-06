// `/diag/state` connections.tts → the voice state every surface shows.
import type { VisualStateKey } from './states';
import type { Health } from './system';
import type { WireVoice } from './wire';

export type Voice = Health['voice'];
export type VoiceState = Voice['state'];

export function voiceState(tts: WireVoice): Voice {
  return { state: tts.state, retryAfterS: tts.retry_after_s, reason: tts.reason };
}

const TEXT: Record<VoiceState, string> = {
  unknown: '未检测',
  probing: '检测中',
  ready: '就绪',
  cold: '冷启动（第一句会慢）',
  unreachable: '无法连接',
  off: '未配置',
};

/** tts last result codes (server.py `_tts_last`) and why agentd runs text only (voice_provider.py NoVoice, main.py). */
const TTS_RESULT: Readonly<Record<string, string>> = {
  connection_lost: '连接断开',
  unreachable: '无法连接',
  tts_unavailable: '服务不可用',
  timeout: '响应超时',
  bad_stream: '音频流损坏',
  empty_stream: '未返回音频',
  http_401: '令牌无效',
  http_503: '服务暂不可用或模型未就绪',
  start_failed: '语音模块启动出错',
  secret_store_unavailable: '系统凭据存储无法访问',
  base_failed: '底模下载失败',
  'unsupported:no_model': '当前角色没带声音模型',
  'unsupported:no_voice': '当前角色没有声线',
  'unsupported:no_api_voice': '还没指定 GPT-SoVITS 接口下的声线',
  'unsupported:no_openai_voice': '还没选 OpenAI 兼容接口下的音色',
  plugin_off: '语音已关闭',
};

/** Why agentd runs text only though the voice plug-in is on: said as 不支持：<why>. */
const UNSUPPORTED: Readonly<Record<string, string>> = {
  'unsupported:no_model': TTS_RESULT['unsupported:no_model']!,
  'unsupported:no_voice': TTS_RESULT['unsupported:no_voice']!,
  'unsupported:no_api_voice': TTS_RESULT['unsupported:no_api_voice']!,
  'unsupported:no_openai_voice': TTS_RESULT['unsupported:no_openai_voice']!,
  not_configured: '口型同步接口未填写地址',
  'not_configured:gsv_cpp': 'GPT-SoVITS 引擎未安装',
  'not_configured:gsv_api': 'GPT-SoVITS 接口未填写地址',
  'not_configured:openai_speech': 'OpenAI 兼容接口未填写地址',
};

/** Why a character cannot be read out, as 不支持 says it; null for a reason that is not a refusal. */
export const voiceUnsupported = (reason: string): string | null => UNSUPPORTED[reason] ?? null;
/** speech.py also reports `http_<status>` when the TTS answers with an error; the startup probe's reason is `probe:<code>`. */
export const ttsText = (code: string): string => {
  const missing = /^base_failed:import_missing:(\d+)$/.exec(code)?.[1];
  if (missing) return `文件夹里缺 ${missing} 个底模文件`;
  const c = code.startsWith('probe:') ? code.slice(6) : code.startsWith('base_failed:') ? 'base_failed' : code;
  return TTS_RESULT[c] ?? (/^http_\d+$/.test(c) ? `服务返回错误 ${c.slice(5)}` : '其他原因');
};

const SOURCE: Partial<Record<WireVoice['provider'], string>> = {
  'local-gsv': 'GPT-SoVITS 接口 │ 应用内置',
  'gsv-api': 'GPT-SoVITS 接口',
  'openai-speech': 'OpenAI 兼容接口',
  'remote-ws': '口型同步接口',
};

/** The label of agentd's voice `provider`; null for none. */
export function voiceSource(provider: WireVoice['provider']): string | null {
  return SOURCE[provider] ?? null;
}

/** The `voice_provider` setting's values and their names. */
export const VOICE_PROVIDERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'gsv_cpp', label: SOURCE['local-gsv']! },
  { value: 'gsv_api', label: SOURCE['gsv-api']! },
  { value: 'openai_speech', label: SOURCE['openai-speech']! },
  { value: 'gsv_remote', label: SOURCE['remote-ws']! },
];

export type VoiceInterface = 'gsv' | 'openai' | 'sync';

/** The interfaces the user picks between; the GPT-SoVITS one runs built in (gsv_cpp) or as a service (gsv_api). */
export const VOICE_INTERFACES: ReadonlyArray<{ value: VoiceInterface; label: string }> = [
  { value: 'gsv', label: 'GPT-SoVITS 接口' },
  { value: 'openai', label: 'OpenAI 兼容接口' },
  { value: 'sync', label: '口型同步接口' },
];

/** The interface a `voice_provider` value speaks through; null for an unknown value. */
export function voiceInterface(provider: unknown): VoiceInterface | null {
  if (provider === 'gsv_cpp' || provider === 'gsv_api') return 'gsv';
  if (provider === 'openai_speech') return 'openai';
  if (provider === 'gsv_remote') return 'sync';
  return null;
}

/** The synthesis' lamp: ready or cold is ok, a probe or the base model, absent or downloading, waits, anything that keeps it
 *  silent is broken. */
export function voiceLamp(v: Voice, retryLeft: number | null): [VisualStateKey, string] {
  if (v.state === 'cold' && v.reason === 'base_absent') return ['waiting', '底模未下载'];
  if (v.state === 'cold' && v.reason === 'base_downloading') return ['waiting', '底模下载中'];
  if (v.state === 'ready' || v.state === 'cold') return ['ok', TEXT[v.state]];
  if (v.state === 'unknown' || v.state === 'probing') return ['waiting', TEXT.probing];
  if (v.state === 'off' && v.reason === 'plugin_off') return ['stopped', TTS_RESULT.plugin_off!];
  // A voice off without a reason was never set up: no service address.
  const why = v.state === 'off' ? UNSUPPORTED[v.reason ?? 'not_configured'] : undefined;
  return ['broken', why ? `不支持：${why}` : voiceText(v.state, retryLeft, v.reason)];
}

/** Whether a reply is read out: 会出声 │ <provider> when it is, else the synthesis' own lamp. */
export function voiceVerdict(v: Voice, provider: WireVoice['provider'] | null, retryLeft: number | null): [VisualStateKey, string] {
  const [tone, text] = voiceLamp(v, retryLeft);
  if (tone !== 'ok') return [tone, text];
  const name = provider && voiceSource(provider);
  return ['ok', name ? `会出声 │ ${name}` : '会出声'];
}

/** The state's label with agentd's reason: an off voice that was configured failed to start, one the character or the plug-in
 *  rules out says so, an unreachable one says what failed and the whole seconds left until a retry. */
export function voiceText(state: VoiceState, retryLeft: number | null, reason?: string | null): string {
  if (state === 'off') {
    if (reason === 'plugin_off') return TTS_RESULT.plugin_off!;
    if (!reason || reason === 'not_configured') return TEXT.off;
    return UNSUPPORTED[reason] ? `不支持：${UNSUPPORTED[reason]}` : `启动失败：${ttsText(reason)}`;
  }
  if (state === 'cold' && reason === 'base_absent') return '底模未下载';
  if (state === 'cold' && reason === 'base_downloading') return '底模下载中';
  if (state !== 'unreachable') return TEXT[state];
  const text = reason ? `${TEXT.unreachable}：${ttsText(reason)}` : TEXT.unreachable;
  return retryLeft != null && retryLeft > 0 ? `${text} │ ${Math.ceil(retryLeft)} 秒后可重试` : text;
}

const SHORT: Record<VoiceState, string> = { unknown: '检测中', probing: '检测中', ready: '就绪', cold: '待唤醒', unreachable: '无法连接', off: '未配置' };

/** The state in a word or two for a one-line status cell; an off voice that was configured is 启动失败, one ruled out 不支持. */
export function voiceShort(state: VoiceState, reason?: string | null): string {
  if (state === 'cold' && reason === 'base_absent') return '未下载底模';
  if (state === 'cold' && reason === 'base_downloading') return '下载底模';
  if (state === 'off' && reason === 'plugin_off') return '已关闭';
  if (state === 'off' && reason && UNSUPPORTED[reason] && reason !== 'not_configured') return '不支持';
  return state === 'off' && reason && reason !== 'not_configured' ? '启动失败' : SHORT[state];
}

/** The base model's download hosts (agentd's `sources`) in words; any other host as is. */
const BASE_SOURCES: Readonly<Record<string, string>> = { 'huggingface.co': 'Hugging Face', 'github.com': 'GitHub' };

/** What the absent base model's download takes, from agentd's `bytes_total` and `sources`: 约 2.6 GB (whole MB under 1 GB)，来自 …. */
export function voiceBaseOffer(bytes: number, sources: readonly string[]): string {
  const size = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
  return `约 ${size}，来自 ${sources.map((s) => BASE_SOURCES[s] ?? s).join('、')}`;
}
