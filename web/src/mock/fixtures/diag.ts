import type {
  Health,
  Pipeline,
  RenderSample,
  StageStatus,
  Turn,
  TurnDot,
  TurnResult,
} from '../../domain';
import { at, DAY, NOW, seeded, SECOND } from './clock';

export const HEALTH: Health = {
  agentd: { up: true, started_at: at(13, 20) },
  runtime: { ready: true, name: 'Codex', error: null },
  avatar: { child: 'running', fps: 60 },
  voice: { state: 'unreachable', retryAfterS: null },
};

/** 60 one-second samples ending 14:31:59; gpu is ms. A stall at 22–23 s, suspended 46–50 s. */
export const RENDER_STATS: RenderSample[] = Array.from({ length: 60 }, (_, i) => {
  const t = at(14, 31) + i * SECOND;
  const spike = i === 22 ? 1 : i === 23 ? 0.5 : 0;
  if (i >= 46 && i <= 50) return { at: t, fps: null, p95_ms: null, gpu_ms: null, suspended: true };
  if (i === 59) return { at: t, fps: 59, p95_ms: 15.6, gpu_ms: 6.1 };
  return {
    at: t,
    fps: Math.round(59 + Math.sin(i / 3) - 15 * spike),
    p95_ms: Math.round((15.4 + 0.4 * Math.sin(i / 4) + 9.2 * spike) * 10) / 10,
    gpu_ms: Math.round((6.1 + 0.3 * Math.cos(i / 5) + 5.7 * spike) * 10) / 10,
  };
});

export const PIPELINE: Pipeline = { fps_target: 60, suspended: false, gpu_allocated_mb: 412 };

type StageRow = [string, number, number, StageStatus?];
const turn = (
  id: string,
  t: [number, number, number],
  source: string,
  result: TurnResult,
  duration_ms: number,
  stages: StageRow[],
  marks: Turn['marks'] = [],
): Turn => ({
  id,
  turn_id: `turn-${id}`,
  started_at: at(...t),
  source,
  result,
  duration_ms,
  stages: stages.map(([name, start_ms, d, status]) => ({ name, start_ms, duration_ms: d, status: status ?? 'done' })),
  marks,
});

/** Trace turns. tr6 was cut by push-to-talk: its last stage is interrupted, not failed; marks name their reference. */
export const TURNS: Turn[] = [
  turn('tr0', [14, 32, 4], '对话', 'running', 2600, [['接收输入', 0, 40], ['读取上下文', 40, 260], ['模型调用', 300, 2300, 'current']]),
  turn(
    'tr1',
    [14, 31, 58],
    '对话 · 旁路',
    'ok',
    1800,
    [['接收输入', 0, 40], ['读取上下文', 40, 220], ['动作决策', 260, 180], ['模型调用', 440, 1120], ['工具：git log', 1560, 140], ['写回记忆', 1700, 60], ['语音输出', 1760, 40]],
    [{ at_ms: 1020, label: '首字 1.02 s（模型后 0.58 s）' }],
  ),
  turn('tr2', [14, 31, 2], '主动发言 · 久坐', 'skipped', 400, [['接收观察', 0, 30], ['动作决策', 30, 340], ['门控：免打扰外但刚说过话', 370, 30]]),
  turn(
    'tr3',
    [14, 29, 40],
    '对话',
    'ok',
    6200,
    [['接收输入', 0, 50], ['读取上下文', 50, 400], ['模型调用', 450, 5300], ['写回记忆', 5750, 450]],
    [{ at_ms: 1570, label: '首字 1.57 s（模型后 1.12 s）' }],
  ),
  turn(
    'tr6',
    [14, 28, 15],
    '语音 · 按住说话',
    'interrupted',
    3100,
    [['接收输入', 0, 80], ['读取上下文', 80, 300], ['模型调用', 380, 2400], ['语音输出', 2780, 320, 'interrupted']],
    [
      { at_ms: 1240, label: '首字 1.24 s（模型后 0.86 s）' },
      { at_ms: 3100, label: '打断 · ptt' },
    ],
  ),
  turn('tr4', [14, 26, 11], '角色运行 · 周报 v2', 'ok', 42_000, [['计划', 0, 3000], ['工具：读文件', 3000, 6000], ['模型调用', 9000, 28_000], ['写入产物', 37_000, 5000]]),
  turn(
    'tr7',
    [14, 25, 51],
    '对话',
    'ok',
    9000,
    [['接收输入', 0, 40], ['读取上下文', 40, 300], ['模型调用', 340, 8200], ['写回记忆', 8540, 460]],
    [{ at_ms: 1100, label: '首字 1.10 s（模型后 0.76 s）' }],
  ),
  turn('tr5', [14, 24, 3], '观察摘要', 'failed', 900, [['读取窗口文字', 0, 300], ['模型调用', 300, 600, 'failed']]),
  turn(
    'tr8',
    [14, 14, 0],
    '对话',
    'ok',
    12_000,
    [['接收输入', 0, 40], ['读取上下文', 40, 360], ['模型调用', 400, 11_200], ['写回记忆', 11_600, 400]],
    [{ at_ms: 1800, label: '首字 1.80 s（模型后 1.40 s）' }],
  ),
];

const DOT_SOURCES = ['对话', '主动发言', '观察摘要', '角色运行', '语音'];

/** Turns of the last 24 h (`/trace/turns?since`). Today's only failure is tr5; earlier failures fall before midnight. */
export const TURN_DOTS: TurnDot[] = (() => {
  const rnd = seeded(11);
  const out: TurnDot[] = TURNS.map((x) => ({ id: x.id, turn_id: x.turn_id, started_at: x.started_at, duration_ms: x.duration_ms, result: x.result, source: x.source }));
  for (let i = 0; i < 150; i++) {
    const t = NOW - DAY + Math.round(rnd() * DAY);
    const h = new Date(t).getHours();
    const r = rnd();
    const fast = rnd();
    if ((h < 8 && rnd() < 0.85) || t > at(14, 23)) continue;
    let result: TurnResult = r < 0.05 ? 'failed' : r < 0.08 ? 'interrupted' : r < 0.2 ? 'skipped' : 'ok';
    if (result === 'failed' && t >= at(0, 0)) result = 'ok';
    const duration_ms = Math.round(10 ** (2.3 + fast * 2.2 - (result === 'skipped' ? 0.6 : 0)));
    out.push({ id: `x${i}`, started_at: t, duration_ms, result, source: DOT_SOURCES[Math.floor(rnd() * 5)] ?? '对话' });
  }
  return out.sort((a, b) => a.started_at - b.started_at);
})();
