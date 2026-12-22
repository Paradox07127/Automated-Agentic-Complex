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

// Where the local zone changes clocks between 3/4 and 3/10 (US zones on 3/8), a day is 23 hours long.
it('each of the 7 days starts at its own local midnight, also across a daylight-saving change', () => {
  const late = new Date(2026, 2, 6, 23, 30).getTime();
  const buckets = bucketsOf([turn('a', late, 'ok', 1000)], '7d', new Date(2026, 2, 10, 12).getTime());
  expect(buckets.map((b) => b.at)).toEqual([4, 5, 6, 7, 8, 9, 10].map((d) => new Date(2026, 2, d).getTime()));
  expect(buckets.map((b) => b.n)).toEqual([0, 0, 1, 0, 0, 0, 0]);
});

// In a zone with a half-hour offset (UTC+5:30, +9:30), a UTC hour starts at a local half past.
it('each of the 24 hours starts at a local whole hour', () => {
  const end = new Date(2026, 10, 30, 12, 40).getTime();
  const buckets = bucketsOf([turn('a', new Date(2026, 10, 30, 12, 10).getTime(), 'ok', 1000)], '24h', end);
  expect(buckets.map((b) => new Date(b.at).getMinutes())).toEqual(Array(24).fill(0));
  expect(buckets.at(-1)!.at).toBe(new Date(2026, 10, 30, 12).getTime());
  expect(buckets.at(-1)!.n).toBe(1);
});
