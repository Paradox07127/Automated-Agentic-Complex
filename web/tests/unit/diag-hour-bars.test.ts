// 诊断 › 管道's 近 24 小时 / 近 7 天 bars: what a bucket counts.
import { expect, it } from 'vitest';
import type { Turn } from '../../src/domain';
import { bucketsOf } from '../../src/pages/diag/HourBars';

const turn = (id: string, started_at: number, result: Turn['result'], duration_ms: number): Turn => ({
  id, turn_id: id, started_at, source: 'text', result, duration_ms, stages: [], marks: [],
});

it('an interrupted turn is not counted as a success, nor in the p50 of the successes', () => {
  const end = new Date(2026, 10, 30, 12, 30).getTime();
  const at = new Date(2026, 10, 30, 12).getTime();
  const b = bucketsOf([turn('a', at + 60_000, 'ok', 1000), turn('b', at + 120_000, 'interrupted', 9000)], '24h', end).at(-1)!;
  expect([b.n, b.ok, b.fail, b.p50]).toEqual([2, 1, 0, 1000]);
});
