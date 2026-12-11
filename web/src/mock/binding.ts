// GET and PUT /characters/:character_id/binding (binding.py): `si` speaks with her package voice; the others have none. A PUT replaces her persona overrides.
import { CHARACTERS } from './fixtures';
import type { MockRoute } from './types';

const VOICES: Record<string, { voice_id: string; language: string; source: 'package' | 'user' }> = {
  si: { voice_id: 'si', language: 'zh', source: 'package' },
};

/** Her package's six editable persona fields (binding.py `defaults`), the same synthetic text for every character. */
const DEFAULTS = {
  user_title: '管理员',
  identity: '示例工业公司的外勤人员，负责野外勘测。',
  personality: '温和、认真，对没见过的东西很好奇。',
  relationship: '把你当作可靠的同事，有事先和你商量。',
  tone_rules: ['日常闲聊一到两句。', '不写括号里的动作旁白。'],
  catchphrases: [{ phrase: '嗯！', when: '同意、下决心的时候。' }],
};
const OVERRIDES: Record<string, Record<string, unknown>> = {};
const persona = (id: string) => {
  const overrides = OVERRIDES[id] ?? {};
  return { overrides, defaults: DEFAULTS, source: Object.keys(overrides).length ? 'user' : 'package' };
};

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/binding',
    handler: ({ params }) => {
      const id = params.character_id ?? '';
      if (!CHARACTERS.some((c) => c.id === id)) return { status: 404, body: { error: 'unknown_character' } };
      return {
        status: 200,
        body: {
          character_id: id,
          revision: 0,
          voice: VOICES[id] ?? null,
          motion: { driver: 'game', source: 'global' },
          persona: persona(id),
        },
      };
    },
  },
  {
    method: 'PUT',
    path: '/characters/:character_id/binding',
    handler: ({ params, body }) => {
      const id = params.character_id ?? '';
      if (!CHARACTERS.some((c) => c.id === id)) return { status: 404, body: { error: 'unknown_character' } };
      const p = (body as { persona?: { overrides: Record<string, unknown> } | null }).persona;
      if (p !== undefined) OVERRIDES[id] = p?.overrides ?? {};
      return {
        status: 200,
        body: { character_id: id, revision: 1, voice: VOICES[id] ?? null, motion: { driver: 'game', source: 'global' }, persona: persona(id) },
      };
    },
  },
];
