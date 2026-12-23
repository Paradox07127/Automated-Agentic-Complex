import type { WireRun } from '../../domain/wire';
import { at, MINUTE, NOW, SECOND, seeded } from './clock';
import { C2, C3 } from './ids';
import { run, WIRE_TASK_RUNS } from './wire/runs';

/**
 * Conversation runs filling the morning. Durations are log-normal with two long tails, so they
 * show a spread instead of a dozen stacked values.
 */
function conversationRuns(count: number): WireRun[] {
  const rnd = seeded(29);
  const busy = WIRE_TASK_RUNS.map((r) => [r.started_at * SECOND, (r.ended_at ?? NOW / SECOND) * SECOND] as const);
  const out: WireRun[] = [];
  let t = at(8, 5);
  for (let i = 0; out.length < count; i++) {
    const z = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    let dur = Math.round(Math.min(900, Math.max(6, Math.exp(Math.log(80) + 0.9 * z)))) * SECOND;
    if (out.length === 17) dur = 1152 * SECOND;
    if (out.length === 31) dur = 1060 * SECOND;
    const clash = busy.find(([s, e]) => t < e + MINUTE && t + dur > s - MINUTE);
    if (clash) {
      t = clash[1] + 2 * MINUTE;
      continue;
    }
    out.push(run(`run-${(4096 + i * 37).toString(16)}`, false, 0, out.length === 20 ? 'cancelled' : 'completed', t / SECOND, (t + dur) / SECOND, out.length % 3 === 0 ? C3 : C2));
    t += dur + Math.round((1 + rnd() * 4) * MINUTE);
  }
  return out;
}

/** `GET /agent/runs`: exactly the 50 the backend returns, oldest first. */
export const WIRE_RUNS: WireRun[] = [...conversationRuns(45), ...WIRE_TASK_RUNS].sort((a, b) => a.started_at - b.started_at);
