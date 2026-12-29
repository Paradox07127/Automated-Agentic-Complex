// A character's Breeze reference clips and parameters (voice/references.py, voice/tuning.py) in agentd's shapes.
import type { WireBreezeReference, WireBreezeTuning } from '../domain/wire';
import type { MockRoute } from './types';

const EMPTY: WireBreezeTuning = { reference_id: null, emotion_strength: null, temperature: null, top_k: null, seed: null, emotion_references: null };

type Clip = Omit<WireBreezeReference, 'default' | 'current' | 'emotions'> & { language: string; tags?: WireBreezeReference['emotions'] };

const PACKAGE: Clip[] = [
  { id: 'reference-1', name: 'reference-1', text: '嗯，可你沉睡的这十年，外面的一切早就变了。', source: 'package', language: 'zh', duration_s: 6.2 },
  { id: 'reference-2', name: 'reference-2', text: '今天天气真好，我们出去走走吧！', source: 'package', language: 'zh', duration_s: 4.2, tags: ['happy', 'confident'] },
  { id: 'reference-en', name: 'reference-en', text: 'Ten years have passed while you slept, and everything outside has changed.', source: 'package', language: 'en', duration_s: 5.4 },
];

/** The defaults GET /characters/:id/voice/breeze answers with. */
export const BREEZE_DEFAULTS = { emotion_strength: 1.5 };

const uploads = new Map<string, Clip[]>();
const tunings = new Map<string, WireBreezeTuning>();
let n = 0;

const mine = (cid: string) => {
  if (!uploads.has(cid)) uploads.set(cid, []);
  return uploads.get(cid)!;
};
const tuning = (cid: string) => tunings.get(cid) ?? EMPTY;

function list(cid: string, language: string): WireBreezeReference[] {
  const clips = [...PACKAGE, ...mine(cid)].filter((c) => c.language === language);
  const chosen = clips.find((c) => c.id === tuning(cid).reference_id) ?? clips[0];
  const given = tuning(cid).emotion_references ?? {};
  return clips.map(({ tags = [], ...c }) => ({
    ...c,
    default: c.id === clips[0]!.id,
    current: c.id === chosen!.id,
    emotions: [...new Set([...tags, ...(Object.keys(given) as typeof tags)])].filter((e) => (e in given ? given[e] === c.id : chosen!.source === 'package' && tags.includes(e))),
  }));
}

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
      const sent = body as { pcm_base64: string; name: string; text: string; language: string; base: boolean; emotions: WireBreezeReference['emotions'] };
      const clip: Clip = { id: `user-${(0x10000000 + ++n).toString(16)}`, name: sent.name, text: sent.text.trim(), source: 'user', language: sent.language, duration_s: atob(sent.pcm_base64).length / 48000 };
      const cid = params.character_id ?? '';
      mine(cid).push(clip);
      const now = tuning(cid);
      tunings.set(cid, { ...now, reference_id: sent.base ? clip.id : now.reference_id, emotion_references: { ...now.emotion_references, ...Object.fromEntries(sent.emotions.map((e) => [e, clip.id])) } });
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
      const next = { ...EMPTY, ...(body as { tuning: WireBreezeTuning }).tuning };
      tunings.set(params.character_id ?? '', next);
      return { status: 200, body: { tuning: next } };
    },
  },
];
