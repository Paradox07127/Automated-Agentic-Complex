// agentd's voice tuning routes for the fake bridge: GET/PUT /characters/:id/voice, POST /voice/preview, GET /voice/reference.
import type { WireVoiceProfile, WireVoiceTuning } from '../../domain/wire';
import { NO_VOICE } from '../../mock/fixtures';
import type { MockRoute } from '../../mock/types';

/** `demo=voice-down`: the TTS service does not answer, so the voice pane is blocked. */
const VOICE_DEMO: Readonly<Record<string, string>> = { 'voice-down': 'unreachable' };

const UNSET: WireVoiceTuning = { profile: null, postprocess: null, reference_id: null, temperature: null, top_k: null, sample_steps: null, cfg_rate: null };

const REFERENCES = [
  { id: 'calm', duration_s: 5.9, text: '平静地说完这一句，语气放松一点就好。' },
  { id: 'bright', duration_s: 4.2, text: '今天天气真好，我们出去走走吧！' },
  { id: 'low', duration_s: 6.4, text: '夜深了，声音放轻一些，慢慢说。' },
];

const PROFILES: WireVoiceProfile[] = [
  { id: '', variant: 'v5turbo', postprocess: 'fix', defaults: { temperature: 0.7, top_k: 5, sample_steps: 4, cfg_rate: 0 }, default_reference_id: 'calm', references: REFERENCES, version: '20261130.1' },
  { id: 'dev', variant: 'v5dev', postprocess: null, defaults: { temperature: 0.7, top_k: 5, sample_steps: 32, cfg_rate: 0.7 }, default_reference_id: 'calm', references: REFERENCES, version: '20261130.1' },
];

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

/** The voice routes; `demo` reads the page's `demo=` parameter. Saved tunings live as long as the bridge. */
export function voiceRoutes(demo: () => string | null): MockRoute[] {
  const saved = new Map<string, WireVoiceTuning>();
  const reason = (id: string) => VOICE_DEMO[demo() ?? ''] ?? (NO_VOICE.has(id) ? 'no_voice' : null);
  return [
    {
      method: 'GET',
      path: '/characters/:character_id/voice',
      handler: ({ params }) => {
        const id = params.character_id ?? '';
        const why = reason(id);
        return { status: 200, body: { tuning: saved.get(id) ?? UNSET, language: why === 'no_voice' ? null : 'zh', service: { profiles: why ? [] : PROFILES, reason: why } } };
      },
    },
    {
      method: 'PUT',
      path: '/characters/:character_id/voice',
      handler: ({ params, body }) => {
        const tuning = { ...UNSET, ...(body as { tuning?: Partial<WireVoiceTuning> } | null)?.tuning };
        saved.set(params.character_id ?? '', tuning);
        return { status: 200, body: { tuning } };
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
