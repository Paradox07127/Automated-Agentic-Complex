// agentd's voice tuning routes for the fake bridge: GET/PUT /characters/:id/voice, POST /voice/preview, GET /voice/reference.
import type { WireCharacterVoice, WireGsvApiVoice, WireOpenaiVoice, WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import { NO_VOICE } from '../../mock/fixtures';
import type { MockRoute } from '../../mock/types';

/** `demo=voice-down`: the TTS service does not answer, so the voice pane is blocked. */
const VOICE_DEMO: Readonly<Record<string, string>> = { 'voice-down': 'unreachable' };

/** `demo=voice-breeze-en` and `voice-breeze-ja`: her voice in English or Japanese. */
const DEMO_LANGUAGE: Readonly<Record<string, string>> = { 'voice-breeze-en': 'en', 'voice-breeze-ja': 'ja' };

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

/** The package's own model for the built-in engine: its reference clips in her language, the first the default. */
const PACKAGE_PROFILES: WireVoiceProfile[] = [
  {
    id: '', variant: 'v5turbo', postprocess: null, defaults: { temperature: 1, top_k: 15, sample_steps: null, cfg_rate: null }, default_reference_id: 'reference-1', version: '20261130.1',
    references: REFERENCES.map((r, i) => ({ ...r, id: `reference-${i + 1}` })),
  },
];

/** `demo=voice-api`: her voice on the GPT-SoVITS 接口, as a server's weights and reference clip. */
const GSV_API: WireGsvApiVoice = {
  gpt_weights: 'GPT_weights_v2/si-e15.ckpt',
  sovits_weights: 'SoVITS_weights_v2/si_e8_s400.pth',
  ref_audio_path: '/data/ref/si_calm.wav',
  prompt_text: '平静地说完这一句，语气放松一点就好。',
  prompt_lang: 'zh',
};

/** `demo=voice-openai`: her voice on the OpenAI 兼容接口. */
const OPENAI: WireOpenaiVoice = { model: 'kokoro', voice: 'zf_xiaoxiao' };

/** The OpenAI 兼容接口's voices, as a Kokoro server lists them. */
const OPENAI_VOICES = ['af_heart', 'zf_xiaoxiao', 'jf_alpha'];

/** `seconds` of a 440 Hz sine, s16le mono, as base64. */
function sine(rate: number, seconds: number): string {
  const n = Math.round(rate * seconds);
  const bytes = new Uint8Array(n * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.3 * 32767), true);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

type Saved = Pick<WireCharacterVoice, 'tuning' | 'gsv_api' | 'openai_speech'>;

/** The voice routes; `demo` reads the page's `demo=` parameter. Saved voices live as long as the bridge. */
export function voiceRoutes(demo: () => string | null): MockRoute[] {
  const saved = new Map<string, Saved>();
  const reason = (id: string) => VOICE_DEMO[demo() ?? ''] ?? (NO_VOICE.has(id) ? 'no_voice' : null);
  const initial = (): Saved => ({ tuning: UNSET, gsv_api: demo() === 'voice-api' ? GSV_API : null, openai_speech: demo() === 'voice-openai' ? OPENAI : null });
  return [
    {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: ({ params }) => {
        const id = params.character_id ?? '';
        const why = reason(id);
        const profiles = demo()?.startsWith('voice-builtin') ? PACKAGE_PROFILES : PROFILES;
        const body: WireCharacterVoice = {
          ...(saved.get(id) ?? initial()), language: why === 'no_voice' ? null : DEMO_LANGUAGE[demo() ?? ''] ?? 'zh', service: { profiles: why ? [] : profiles, reason: why }, openai_voices: OPENAI_VOICES,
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
        const before = saved.get(id) ?? initial();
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
