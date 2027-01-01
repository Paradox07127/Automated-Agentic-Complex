// GET and DELETE /characters/:character_id/update (character/pack_changes.py): `pack=updated` in the page address opens on the card of an
// update that touched much of what the user changed, `pack=small` on one that touched nothing.
import type { CharacterUpdateResponse } from '../bridge/agentd-routes.generated';
import type { MockRoute } from './types';

type Update = NonNullable<CharacterUpdateResponse['update']>;

const scene = (key: string, group: string) => ({ key, kind: 'event', posture: 'stand', group });
const motion = (at: ReturnType<typeof scene>, clip: string, name: string) => ({ kind: 'motion' as const, scene: at, clip, name, play: [clip] });
const DONE = scene('session.done', 'session.done');
const GREET = scene('user.greet', 'user.greet');

const SMALL: Update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, both: [], gone: [], added: [] };
const MANY: Update = {
  ...SMALL,
  motions: 6,
  scenes: 95,
  persona: true,
  both: [
    { ...motion(DONE, 'pat_a', '点头'), mine: 4, theirs: 1 },
    { ...motion(scene('session.thinking', 'session.thinking'), 'think_a', '手托下巴侧头思考一会儿再抬眼看你'), mine: 0.5, theirs: null },
    { kind: 'link', clip: 'ponder_start', name: '低头沉思', play: ['ponder_start'], fields: ['next', 'hold_seconds'] },
    { kind: 'persona', field: 'tone_rules', mine: ['句子短一点。', '多开点玩笑。'], theirs: ['日常闲聊一到两句，不写括号里的动作旁白。', '提到自己的研究时话会变多。'] },
    { kind: 'temper', part: 'scale', field: 'joy', mine: 0.7, theirs: 1.5 },
    { kind: 'voice', service: 'breeze_cpp', use: 'happy', mine: 'reference-1', theirs: 'reference-2' },
    { kind: 'voice', service: 'breeze_cpp', use: '', mine: 'reference-2', theirs: 'reference-1' },
  ],
  gone: [
    { kind: 'motion', name: '大笑', off: false }, { kind: 'motion', name: '转身', off: true }, { kind: 'voice', use: 'sad' },
    { kind: 'scene', scene: { key: 'mood.low', kind: 'mood', posture: 'stand', group: 'idle' } },
    { kind: 'outfit', id: 'winter', name: '冬装' }, { kind: 'outfit', id: 'summer', name: '满潜' },
  ],
  added: [motion(GREET, 'wave_a', '小幅挥手'), motion(GREET, 'fidget_a', '张开双臂欢迎')],
};

/** `character`'s card for `asked`, the address's `pack`. */
export function packUpdateRoutes(character: string, asked: string | null): MockRoute[] {
  let update = asked === 'updated' ? MANY : asked === 'small' ? SMALL : null;
  return [
    { method: 'GET', path: '/characters/:character_id/update', handler: ({ params }) => ({ status: 200, body: { update: params.character_id === character ? update : null } }) },
    { method: 'DELETE', path: '/characters/:character_id/update', handler: () => ((update = null), { status: 200, body: { ok: true } }) },
  ];
}
