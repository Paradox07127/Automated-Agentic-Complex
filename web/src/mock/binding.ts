// GET and PUT /characters/:character_id/binding (binding.py): `si` speaks with her package voice; the others have none. A PUT replaces her persona overrides.
import { CHARACTERS } from './fixtures';
import { v31Id } from './fixtures/ids';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

const VOICES: Record<string, { provider: string; voice_id: string; language: string; source: 'package' | 'user' }> = {
  si: { provider: 'gsv_cpp', voice_id: 'si', language: 'zh', source: 'package' },
};

/** Her package's editable persona fields (binding.py `defaults`), the same synthetic text for every character. */
const DEFAULTS = {
  identity: '宏山科学院的研究员，现在借调来做你的助手。',
  personality: '温和、认真，对没见过的东西很好奇',
  relationship: '把你当作新来的同事，客气但有点拘谨。',
  tone_rules: ['日常闲聊一到两句。', '不写括号里的动作旁白。'],
  catchphrases: [
    { phrase: '……嗯，我在。', when: '被点击时' },
    { phrase: '交给我吧。', when: '接下任务时' },
    { phrase: '这么晚还没睡？', when: '深夜' },
  ],
  temper: { energy: 0.05, joy: 1.2, hurt: 1.25, recover: 1.25, outward: 1.15, reactions: { praise: 'confident', insult: 'angry', pat: 'sulky', pinch: 'sulky', failed: 'confident' }, likes: { walk: 1.35, observe: 1.15, quiet_sit: 0.75 } },
};
/** `si` opens with a field the user changed (和你), as the mockup draws her 设定. */
const OVERRIDES: Record<string, Record<string, unknown>> = {
  si: { relationship: '把你当作可靠的同事，有事先和你商量。' },
};
const persona = (id: string) => {
  const overrides = OVERRIDES[id] ?? {};
  return { overrides, defaults: { name: CHARACTERS.find((c) => c.id === id)?.name, ...DEFAULTS }, source: Object.keys(overrides).length ? 'user' : 'package', user_title: { text: '小林', fact_id: v31Id('a1') } };
};

const binding = (id: string, revision: number) => ({ character_id: id, revision, voice: VOICES[id] ?? null, motion: { driver: 'game', source: 'global' }, persona: persona(id) });
const known = (id: string) => CHARACTERS.some((c) => c.id === id);

export const routes: MockRoute[] = [
  { method: 'GET', path: '/characters/:character_id/binding', handler: ({ params: { character_id: id = '' } }) => (known(id) ? ok(binding(id, 0)) : bad('unknown_character', 404)) },
  {
    method: 'PUT',
    path: '/characters/:character_id/binding',
    handler: ({ params: { character_id: id = '' }, body }) => {
      if (!known(id)) return bad('unknown_character', 404);
      const p = (body as { persona?: { overrides: Record<string, unknown> } | null }).persona;
      if (p !== undefined) OVERRIDES[id] = p?.overrides ?? {};
      return ok(binding(id, 1));
    },
  },
];
