// agentd's voice tuning routes for the fake bridge: GET/PUT /characters/:id/voice, POST /voice/preview, GET /voice/reference.
import { toBase64 } from '../../domain/pcm';
import type { WireCharacterVoice, WireGsvApiVoice, WireOpenaiVoice, WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import { NO_VOICE } from '../../mock/fixtures';
import type { MockRoute } from '../../mock/types';

const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null, loudness_db: null };

const REFERENCES = [
  { id: 'calm', duration_s: 5.9, text: '平静地说完这一句，语气放松一点就好。' },
  { id: 'bright', duration_s: 4.2, text: '今天天气真好，我们出去走走吧！' },
  { id: 'low', duration_s: 6.4, text: '夜深了，声音放轻一些，慢慢说。' },
];

const PROFILES: WireVoiceProfile[] = [
  { id: '', variant: 'v5turbo', postprocess: 'fix', defaults: { temperature: 0.7, top_k: 5, sample_steps: 4, cfg_rate: 0 }, default_reference_id: 'calm', references: REFERENCES, version: '20261130.1' },
  { id: 'dev', variant: 'v5dev', postprocess: null, defaults: { temperature: 0.7, top_k: 5, sample_steps: 32, cfg_rate: 0.7 }, default_reference_id: 'calm', references: REFERENCES, version: '20261130.1' },
];

/** The OpenAI 兼容接口's voices, as a Kokoro server lists them. */
const OPENAI_VOICES = ['af_heart', 'zf_xiaoxiao', 'jf_alpha'];

/** `seconds` of a 440 Hz sine, s16le mono, as base64. */
function sine(rate: number, seconds: number): string {
  const n = Math.round(rate * seconds);
  return toBase64(Int16Array.from({ length: n }, (_, i) => Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.3 * 32767)));
}

type Saved = Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>;
const NEW: Saved = { tuning: UNSET, gsv_api: null, openai_speech: null };

/** The voice routes. Saved voices live as long as the bridge. */
export function voiceRoutes(): MockRoute[] {
  const saved = new Map<string, Saved>();
  const reason = (id: string) => (NO_VOICE.has(id) ? 'no_voice' : null);
  return [
    {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: ({ params }) => {
        const id = params.character_id ?? '';
        const why = reason(id);
        const body: WireCharacterVoice = {
          ...(saved.get(id) ?? NEW), language: why ? null : 'zh', service: { profiles: why ? [] : PROFILES, reason: why }, openai_voices: OPENAI_VOICES,
        };
        return { status: 200, body };
      },
    },
    {
      method: 'PUT',
      path: '/characters/:character_id/voice',
      handler: ({ params, body }) => {
        const id = params.character_id ?? '';
        const sent = (body ?? {}) as Partial<{ tuning: Partial<WireVoiceTuning>; gsv_api: WireGsvApiVoice | null; openai_speech: WireOpenaiVoice | null }>;
        const before = saved.get(id) ?? NEW;
        const next: Saved = {
          tuning: { ...UNSET, ...sent.tuning },
          gsv_api: sent.gsv_api !== undefined ? sent.gsv_api : before.gsv_api,
          openai_speech: sent.openai_speech !== undefined ? sent.openai_speech : before.openai_speech,
        };
        saved.set(id, next);
        return { status: 200, body: next };
      },
    },
    {
      method: 'POST',
      path: '/voice/preview',
      handler: ({ body }) => {
        const why = reason((body as { character?: string } | null)?.character ?? '');
        if (why) return { status: 200, body: { ok: false, reason: why, first_audio_ms: null, total_ms: null, audio_ms: null, rtf: null, sample_rate: null, pcm_base64: null } };
        return { status: 200, body: { ok: true, reason: null, first_audio_ms: 310, total_ms: 210, audio_ms: 1000, rtf: 0.21, sample_rate: 24000, pcm_base64: sine(24000, 1) } };
      },
    },
    { method: 'GET', path: '/voice/reference', handler: () => ({ status: 200, body: { sample_rate: 24000, pcm_base64: sine(24000, 1) } }) },
  ];
}
