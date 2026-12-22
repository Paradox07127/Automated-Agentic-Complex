import { describe, expect, it } from 'vitest';
import type { Bar } from '../../src/surfaces/desktop/comm/commReducer';
import { columnOf, type ColumnInput } from '../../src/surfaces/desktop/tags/presence';

// The status column's pure part: her face, the primary marks in order and the state row.

const SAMPLED = 1_800_000_000;
const NOW = SAMPLED * 1000;
const role = (state: string, extra: Record<string, unknown> = {}) => ({ state, run_id: 'r1', since: SAMPLED - 300, doing: `正在 ${state}`, ...extra });
const presenceOf = (extra: Record<string, unknown> = {}) => ({ sampled_at: SAMPLED, proactive_speech: true, thought: null, role: role('idle'), ...extra });
const col = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null, now = NOW) => columnOf(raw, bar, now, input);
const primary = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null) => col(raw, input, bar).primary.map((m) => m.kind);
const ambient = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null, now = NOW) => col(raw, input, bar, now).ambient.map((m) => m.kind);

describe('columnOf: primary marks', () => {
  it('counts a reminder only once it is due: at 9:00 an armed one at 16:00 has no mark, a triggered one has', () => {
    const at = (h: number) => SAMPLED + h * 3600;
    const later = { id: 'r1', text: '交周报', due_at: at(7), state: 'armed' };
    expect(primary(presenceOf({ pending: { reminders: [later] } }))).toEqual([]);
    expect(col(presenceOf({ pending: { reminders: [later] } }), {}, null, at(7) * 1000).primary).toMatchObject([{ kind: 'reminder', count: 1 }]);
    const fired = { id: 'r2', text: '喝水', due_at: at(-1), state: 'triggered' };
    expect(col(presenceOf({ pending: { reminders: [later, fired], reminders_more: 2 } })).primary).toMatchObject([{ kind: 'reminder', count: 1 }]);
  });

  it('marks a session that failed again after its error was opened', () => {
    const failed = (at: number) => presenceOf({ sessions: [{ id: 's1', status: 'error', state: 'error', updated_at: at }] });
    const opened = new Set(col(failed(SAMPLED - 60)).primary.find((m) => m.kind === 'error')!.errors);
    expect(primary(failed(SAMPLED - 60), { seen: opened })).toEqual([]);
    expect(primary(failed(SAMPLED), { seen: opened })).toEqual(['error']);
  });

  it('counts the waits the open approval card does not stand for', () => {
    const raw = presenceOf({ pending: { approvals: [{ id: 'a1' }], observed_waiting: 1 } });
    expect(col(raw, { asking: 1 }).primary).toMatchObject([{ kind: 'waiting', count: 1 }]);
    expect(primary(presenceOf({ pending: { approvals: [{ id: 'a1' }] } }), { asking: 1 })).toEqual([]);
  });
});

describe('columnOf: state row', () => {
  it('watches while observation is active, or for a screen read just back', () => {
    expect(ambient(presenceOf({ observation: { paused: false, active: true } }))).toEqual(['watching']);
    expect(ambient(presenceOf({ observation: { paused: false } }))).toEqual([]);
    expect(ambient(presenceOf(), { looked: true })).toEqual(['watching']);
  });
});
