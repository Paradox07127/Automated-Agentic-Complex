// 诊断 › 管道's 近 24 小时 bars in the hour a fall daylight-saving change repeats, in the zone the tests run in.
import { expect, it } from 'vitest';
import type { Turn } from '../../src/domain';
import { MINUTE as MIN } from '../../src/domain/units';
import { bucketsOf } from '../../src/pages/diag/HourBars';

// process.env.TZ set here does not reach a vmThreads worker, so the zone is the machine's own.
const off = (t: number) => new Date(t).getTimezoneOffset();
let back: number | null = null;
for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1) && back === null; t += 15 * MIN) if (off(t + 15 * MIN) > off(t)) back = t + 15 * MIN;

it.runIf(back !== null)('counts a turn in the second run of the repeated hour in the last bucket', () => {
  const turn: Turn = { id: 'a', turn_id: 'a', started_at: back! + 15 * MIN, source: 'text', result: 'ok', duration_ms: 1000, stages: [], marks: [] };
  const last = bucketsOf([turn], '24h', back! + 30 * MIN).at(-1)!;
  expect([last.at, last.n]).toEqual([back, 1]);
});
