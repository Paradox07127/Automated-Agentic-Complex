import type { AvatarAction } from '../bridge/protocol';

const act = (section: string, id: string, label: string, enabled: boolean, extra: Partial<AvatarAction> = {}): AvatarAction => ({ id, label, enabled, section, ...extra });

/** Motion metadata as the host sends it; looping motions have no duration, and move motions cannot be played alone. */
const meta = (trigger: string, durationS: number | null, extra: Partial<AvatarAction> = {}): Partial<AvatarAction> => ({
  trigger, durationS, missingReason: null, playable: true, ...extra,
});
const lacks = (reason: string): Partial<AvatarAction> => ({ missing: true, missingReason: reason, playable: false });

export const MOTIONS: AvatarAction[] = [
  act('talk', 'talk', '开口说话', true, { requiredReason: '说话时必须有口型动作', ...meta('说话时', 2.4) }),
  act('talk', 'nod', '点头附和', true, meta('批准之后', 1.6)),
  act('talk', 'whisper', '小声说', true, meta('会议模式下说话时压低声音、凑近一点。', 2.6)),
  act('react', 'click', '被点击', true, meta('点击角色', 1.2)),
  act('react', 'drag', '被拖起', true, { requiredReason: '拖动时必须有被拖起的姿势', ...meta('拖动时', null) }),
  act('react', 'think', '思考', false, meta('等待模型回复', 3, lacks('缺少 think_02'))),
  act('idle', 'idle', '站立待机', true, { requiredReason: '无其他动作时必须有待机动作', ...meta('空闲', null) }),
  act('idle', 'stretch', '伸懒腰', true, meta('久坐提醒', 4)),
  act('idle', 'watch', '看手表', false, meta('待批准超 5 分钟', 3.2)),
  act('move', 'walk', '走动', true, meta('自由活动', null, { playable: false })),
  act('move', 'sit', '坐在窗口顶上', true, meta('窗口静止 30 秒', null, { playable: false })),
  act('move', 'lean', '扶着窗沿', false, meta('靠近窗沿', null, lacks('缺少 lean_02'))),
  act('touch', 'wave', '挥手', true, meta('用户返回时', 1.8, { clips: ['wave_a'] })),
  act('touch', 'hand', '递东西', false, meta('任务交付', 2.2)),
  act('battle', 'pose', '转身亮相', true, meta('待机时偶尔亮个相', 2.4)),
];
