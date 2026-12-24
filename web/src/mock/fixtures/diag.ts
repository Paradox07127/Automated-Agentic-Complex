import type {
  RenderSample,
  TurnResult,
} from '../../domain';
import { at, DAY, NOW, seeded, SECOND } from './clock';

/** One turn on the diag timeline: started_at, duration, result, source. */
interface TurnDot {
  /** trace_id. */
  id: string;
  started_at: number;
  duration_ms: number;
  result: TurnResult;
  source: string;
}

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

export const PIPELINE = { fps_target: 60, gpu_allocated_mb: 412 };

/** Trace turns; tr6 was cut by push-to-talk. */
const TURNS: TurnDot[] = ([
  ['tr0', at(14, 32, 4), '对话', 'running', 2600],
  ['tr1', at(14, 31, 58), '对话 · 旁路', 'ok', 1800],
  ['tr2', at(14, 31, 2), '主动发言 · 久坐', 'skipped', 400],
  ['tr3', at(14, 29, 40), '对话', 'ok', 6200],
  ['tr6', at(14, 28, 15), '语音 · 按住说话', 'interrupted', 3100],
  ['tr4', at(14, 26, 11), '角色运行 · 周报 v2', 'ok', 42_000],
  ['tr7', at(14, 25, 51), '对话', 'ok', 9000],
  ['tr5', at(14, 24, 3), '观察摘要', 'failed', 900],
  ['tr8', at(14, 14, 0), '对话', 'ok', 12_000],
] as const).map(([id, started_at, source, result, duration_ms]) => ({ id, started_at, source, result, duration_ms }));

const DOT_SOURCES = ['对话', '主动发言', '观察摘要', '角色运行', '语音'];

/** Turns of the last 24 h (`/trace/turns?since`). Today's only failure is tr5; earlier failures fall before midnight. */
export const TURN_DOTS: TurnDot[] = (() => {
  const rnd = seeded(11);
  const out: TurnDot[] = [...TURNS];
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
