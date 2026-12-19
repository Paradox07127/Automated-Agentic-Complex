// A character's Breeze reference clips and parameters (voice/references.py, voice/tuning.py) in agentd's shapes. `demo=voice-breeze-mine`
// opens with a clip the user uploaded in use. An upload is refused by the picked file's name: one with `short` or `long` in it is too
// short or too long, one that is not .wav is not a WAV file.
import type { WireBreezeReference, WireBreezeTuning } from '../domain/wire';
import { hashParam } from './fixtures';
import type { MockResponse, MockRoute } from './types';

const EMPTY: WireBreezeTuning = { reference_id: null, emotion_strength: null, temperature: null, top_k: null, seed: null, instructions: null };

type Clip = Omit<WireBreezeReference, 'default' | 'current'> & { language: string };

const PACKAGE: Clip[] = [
  { id: 'reference-1', name: 'reference-1', text: '嗯，可你沉睡的这十年，外面的一切早就变了。', source: 'package', language: 'zh', duration_s: 6.2 },
  { id: 'reference-2', name: 'reference-2', text: '今天天气真好，我们出去走走吧！', source: 'package', language: 'zh', duration_s: 4.2 },
  { id: 'reference-en', name: 'reference-en', text: 'Ten years have passed while you slept, and everything outside has changed.', source: 'package', language: 'en', duration_s: 5.4 },
];

const MINE: Clip = {
  id: 'user-3f9a1c20', name: 'balcony-take-2', text: '夜深了，声音放轻一些，慢慢说给你听。', source: 'user', language: 'zh', duration_s: 7.8,
  created_at: '2026-12-18T10:20:00.000000+00:00',
};

const RAW = {
  zh: {
    happy: '用开心、轻快的语气说', sad: '用难过、低落的语气说，语速稍慢', angry: '用生气、不耐烦的语气说', surprised: '用惊讶、意外的语气说',
    afraid: '用害怕、紧张的语气说', shy: '用害羞、不好意思的语气说', worried: '用担心、不安的语气说', puzzled: '用疑惑、不解的语气说',
    serious: '用严肃、认真的语气说', confident: '用自信、笃定的语气说', sulky: '用赌气、不高兴的语气说', disdain: '用不屑、轻蔑的语气说',
    hurt: '用委屈、受伤的语气说', sleepy: '用困倦、迷糊的语气说，语速稍慢', calm: '',
  },
  en: {
    happy: 'Speak in a happy, cheerful tone.', sad: 'Speak in a sad, downcast tone, a little slower.', angry: 'Speak in an angry, impatient tone.',
    surprised: 'Speak in a surprised, astonished tone.', afraid: 'Speak in a frightened, nervous tone.', shy: 'Speak in a shy, bashful tone.',
    worried: 'Speak in a worried, uneasy tone.', puzzled: 'Speak in a puzzled, confused tone.', serious: 'Speak in a serious, earnest tone.',
    confident: 'Speak in a confident, assured tone.', sulky: 'Speak in a sulky, displeased tone.', disdain: 'Speak in a disdainful, scornful tone.',
    hurt: 'Speak in a hurt, aggrieved tone.', sleepy: 'Speak in a sleepy, drowsy tone, a little slower.', calm: '',
  },
};

/** The defaults GET /characters/:id/voice/breeze answers with (voice/breeze_instructions.json). */
export const BREEZE_DEFAULTS = { emotion_strength: 1.5, instructions: RAW };

const uploads = new Map<string, Clip[]>();
const tunings = new Map<string, WireBreezeTuning>();
let n = 0;

const mine = (cid: string) => {
  if (!uploads.has(cid)) uploads.set(cid, hashParam('demo') === 'voice-breeze-mine' ? [MINE] : []);
  return uploads.get(cid)!;
};
const tuning = (cid: string) => {
  if (!tunings.has(cid)) tunings.set(cid, hashParam('demo') === 'voice-breeze-mine' ? { ...EMPTY, reference_id: MINE.id } : EMPTY);
  return tunings.get(cid)!;
};

function list(cid: string, language: string): WireBreezeReference[] {
  const clips = [...PACKAGE, ...mine(cid)].filter((c) => c.language === language);
  const chosen = clips.find((c) => c.id === tuning(cid).reference_id) ?? clips[0];
  return clips.map((c) => ({ ...c, default: c === clips[0], current: c === chosen }));
}

const refuse = (error: string): MockResponse => ({ status: 400, body: { error } });

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/voice/references',
    handler: ({ params, query }) => ({ status: 200, body: { references: list(params.character_id ?? '', query.get('language') ?? 'zh') } }),
  },
  {
    method: 'POST',
    path: '/characters/:character_id/voice/references',
    handler: ({ params, body }) => {
      const sent = (body ?? {}) as { path?: { displayName?: string }; text?: string; language?: string };
      const file = sent.path?.displayName ?? '';
      if (!/\.wav$/i.test(file)) return refuse('unsupported_format');
      if (/short/i.test(file)) return refuse('too_short');
      if (/long/i.test(file)) return refuse('too_long');
      if (!sent.text?.trim()) return refuse('no_text');
      const clip: Clip = { id: `user-${(0x10000000 + ++n).toString(16)}`, name: file.replace(/\.wav$/i, ''), text: sent.text.trim(), source: 'user', language: sent.language ?? 'zh', duration_s: 5 };
      mine(params.character_id ?? '').push(clip);
      return { status: 201, body: clip };
    },
  },
  {
    method: 'DELETE',
    path: '/characters/:character_id/voice/references/:clip_id',
    handler: ({ params }) => {
      const cid = params.character_id ?? '';
      const left = mine(cid).filter((c) => c.id !== params.clip_id);
      if (left.length === mine(cid).length) return { status: 404, body: { error: 'no_reference' } };
      uploads.set(cid, left);
      if (tuning(cid).reference_id === params.clip_id) tunings.set(cid, { ...tuning(cid), reference_id: null });
      return { status: 200, body: { tuning: tuning(cid) } };
    },
  },
  { method: 'GET', path: '/characters/:character_id/voice/breeze', handler: ({ params }) => ({ status: 200, body: { tuning: tuning(params.character_id ?? ''), defaults: BREEZE_DEFAULTS } }) },
  {
    method: 'PUT',
    path: '/characters/:character_id/voice/breeze',
    handler: ({ params, body }) => {
      const next = { ...EMPTY, ...(body as { tuning?: WireBreezeTuning } | null)?.tuning };
      tunings.set(params.character_id ?? '', next);
      return { status: 200, body: { tuning: next } };
    },
  },
];
