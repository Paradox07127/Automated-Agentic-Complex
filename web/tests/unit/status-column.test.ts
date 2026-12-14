import { describe, expect, it } from 'vitest';
import type { Bar, Phase } from '../../src/surfaces/desktop/comm/commReducer';
import { CHIP_DONE_MS, columnOf, type ColumnInput } from '../../src/surfaces/desktop/tags/presence';

// The status column's pure part: her face, the primary marks in order and the state row.

const SAMPLED = 1_800_000_000;
const NOW = SAMPLED * 1000;
const role = (state: string, extra: Record<string, unknown> = {}) => ({ state, run_id: 'r1', since: SAMPLED - 300, doing: `正在 ${state}`, ...extra });
const presenceOf = (extra: Record<string, unknown> = {}) => ({ sampled_at: SAMPLED, proactive_speech: true, thought: null, role: role('idle'), ...extra });
const barOf = (phase: Phase): Bar => ({
  id: 'l1', kind: 'main', text: phase === 'thinking' ? '' : '好的。', phase, reason: null, error: null, held: false, left: 4000, total: 4000,
});
const col = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null, now = NOW) => columnOf(raw, bar, now, input);
const primary = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null) => col(raw, input, bar).primary.map((m) => m.kind);
const ambient = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null, now = NOW) => col(raw, input, bar, now).ambient.map((m) => m.kind);
const mood = (raw: unknown, input: ColumnInput = {}, bar: Bar | null = null) => col(raw, input, bar).mood;

const ERROR_SESSION = { id: 's1', title: 'Codex', state: 'error', status: 'error' };
const TWO_APPROVALS = { approvals: [{ id: 'a1' }, { id: 'a2' }] };
const ONE_REMINDER = { reminders: [{ id: 'r1' }] };

describe('columnOf: 免打扰', () => {
  it('the moon leads the state row while quiet holds, and is not there otherwise', () => {
    expect(ambient(presenceOf({ role: role('thinking') }), { quiet: true })).toEqual(['quiet', 'working']);
    expect(ambient(presenceOf({ role: role('thinking') }))).toEqual(['working']);
  });
});

describe('columnOf: primary marks', () => {
  it('takes waiting, error, reminder, unread and the ritual in that order, three at most', () => {
    const raw = presenceOf({ pending: { ...TWO_APPROVALS, ...ONE_REMINDER }, sessions: [ERROR_SESSION], ritual: { kind: 'report', since: SAMPLED } });
    expect(primary(raw, { unread: 2 })).toEqual(['waiting', 'error', 'reminder']);
    expect(primary(presenceOf({ pending: ONE_REMINDER, ritual: { kind: 'morning', since: SAMPLED } }), { unread: 2 })).toEqual(['reminder', 'unread', 'ritual']);
    expect(col(presenceOf({ ritual: { kind: 'birthday', since: SAMPLED } })).primary[0]).toMatchObject({ kind: 'ritual', ritual: 'birthday' });
  });

  it('counts approvals, questions and own-app waits, reminders and unread lines', () => {
    const pending = { ...TWO_APPROVALS, questions: [{ id: 'q1' }], approvals_more: 2, reminders: [{ id: 'r1' }], reminders_more: 1 };
    const marks = col(presenceOf({ role: role('running_tool'), pending }), { unread: 4 }).primary;
    // A reminder past the rows (`reminders_more`) cannot be told due or not: it does not count.
    expect(marks.map((m) => [m.kind, m.count])).toEqual([['waiting', 5], ['reminder', 1], ['unread', 4]]);
    expect(col(presenceOf({ role: role('awaiting_input') })).primary[0]).toMatchObject({ kind: 'waiting', count: 1 });
    const own = [{ id: 's1', title: 'Claude', state: 'awaiting_approval', status: 'needs_you', own_app: true }];
    expect(col(presenceOf({ sessions: own })).primary[0]).toMatchObject({ kind: 'waiting', count: 1 });
  });

  it('counts a reminder only once it is due: at 9:00 an armed one at 16:00 has no mark, a triggered one has', () => {
    const at = (h: number) => SAMPLED + h * 3600;
    const later = { id: 'r1', text: '交周报', due_at: at(7), state: 'armed' };
    expect(primary(presenceOf({ pending: { reminders: [later] } }))).toEqual([]);
    expect(col(presenceOf({ pending: { reminders: [later] } }), {}, null, at(7) * 1000).primary).toMatchObject([{ kind: 'reminder', count: 1 }]);
    const fired = { id: 'r2', text: '喝水', due_at: at(-1), state: 'triggered' };
    expect(col(presenceOf({ pending: { reminders: [later, fired], reminders_more: 2 } })).primary).toMatchObject([{ kind: 'reminder', count: 1 }]);
  });

  it('has no waiting mark while the bubble shows an approval card, but her face still asks', () => {
    const raw = presenceOf({ pending: TWO_APPROVALS });
    expect(primary(raw, { asking: 1 })).toEqual([]);
    expect(mood(raw, { asking: 1 })).toBe('asking');
    expect(primary({ ...raw, pending: { ...TWO_APPROVALS, ...ONE_REMINDER } }, { asking: 2 })).toEqual(['reminder']);
  });

  it('keeps an error until it is seen', () => {
    const line = col(presenceOf({ role: role('running_tool') }), {}, barOf('error')).primary[0];
    expect(line).toMatchObject({ kind: 'error', errors: ['line:l1'] });
    expect(primary(presenceOf({ role: role('running_tool') }), { seen: new Set(line!.errors) }, barOf('error'))).toEqual([]);
    expect(col(presenceOf({ sessions: [ERROR_SESSION] })).primary[0]).toMatchObject({ kind: 'error', errors: ['session:s1'] });
    expect(primary(presenceOf({ agent: { state: 'failed', since: SAMPLED, count: 1 } }))).toEqual(['error']);
    expect(primary(presenceOf({ sessions: [ERROR_SESSION] }), { seen: new Set(['session:s1']) })).toEqual([]);
  });

  it('a claimed ritual passed as null goes; one passed in stands for presence\'s', () => {
    const raw = presenceOf({ ritual: { kind: 'report', since: SAMPLED } });
    expect(primary(raw, { ritual: null })).toEqual([]);
    expect(col(presenceOf(), { ritual: { kind: 'morning', since: NOW } }).primary[0]?.ritual).toBe('morning');
  });

  it('offline is the plug alone: no face, no state row', () => {
    const raw = { ...presenceOf({ role: role('running_tool'), pending: TWO_APPROVALS, focus: { until: SAMPLED + 600, minutes: 25 } }), offline: true };
    expect(col(raw, { unread: 3, listening: true, looked: true })).toEqual({
      mood: null, primary: [{ kind: 'offline', count: 0, errors: [], ritual: null }], ambient: [], until: null,
    });
  });
});

describe('columnOf: state row', () => {
  it('spins for every role state at work and for a new turn before her first word', () => {
    for (const state of ['thinking', 'running_tool', 'subagent', 'compacting', 'background']) expect(ambient(presenceOf({ role: role(state) })), state).toEqual(['working']);
    expect(ambient(presenceOf(), {}, barOf('thinking'))).toEqual(['working']);
    expect(ambient(presenceOf())).toEqual([]);
    expect(ambient(presenceOf({ role: role('stale') }))).toEqual([]);
    expect(ambient(presenceOf(), {}, barOf('streaming'))).toEqual([]);
  });

  it('takes listening, working, watching, focus, background and done in that order, four at most', () => {
    const raw = presenceOf({
      role: role('running_tool', { background_runs: 2 }),
      observation: { paused: false, active: true },
      focus: { until: SAMPLED + 600, minutes: 25 },
      agent: { state: 'done', since: SAMPLED, count: 1 },
    });
    expect(ambient(raw, { listening: true })).toEqual(['listening', 'working', 'watching', 'focus']);
    expect(ambient(raw)).toEqual(['working', 'watching', 'focus', 'background']);
    expect(ambient({ ...raw, role: role('idle', { background_runs: 2 }), observation: { paused: true } })).toEqual(['focus', 'background', 'done']);
  });

  it('counts focus minutes left, rounded up, and background runs', () => {
    const raw = presenceOf({ role: role('idle', { background_runs: 2 }), focus: { until: SAMPLED + 600, minutes: 25 } });
    const c = col(raw, {}, null, NOW + 30_000);
    expect(c.ambient).toEqual([{ kind: 'focus', count: 10 }, { kind: 'background', count: 2 }]);
    expect(c.until).toBe(NOW + 60_000);
    expect(ambient(raw, {}, null, NOW + 600_000)).toEqual(['background']);
  });

  it('marks high GPU load of either kind after background and before done, and none for null', () => {
    expect(ambient(presenceOf(), { gpuLoad: 'background' })).toEqual(['load']);
    expect(col(presenceOf(), { gpuLoad: 'settings' }).ambient).toEqual([{ kind: 'load', count: 0 }]);
    expect(ambient(presenceOf(), { gpuLoad: null })).toEqual([]);
    const raw = presenceOf({ role: role('idle', { background_runs: 1 }), agent: { state: 'done', since: SAMPLED, count: 1 } });
    expect(ambient(raw, { gpuLoad: 'settings' })).toEqual(['background', 'load', 'done']);
  });

  it('watches while observation is active, or for a screen read just back', () => {
    expect(ambient(presenceOf({ observation: { paused: false, active: true } }))).toEqual(['watching']);
    expect(ambient(presenceOf({ observation: { paused: false } }))).toEqual([]);
    expect(ambient(presenceOf(), { looked: true })).toEqual(['watching']);
  });

  it('ticks for 8 s after a run or a session is done', () => {
    const agent = { state: 'done', since: SAMPLED, count: 1 };
    expect(col(presenceOf({ agent }), {}, null, NOW + 1000)).toMatchObject({ ambient: [{ kind: 'done', count: 0 }], until: NOW + CHIP_DONE_MS });
    expect(ambient(presenceOf({ agent }), {}, null, NOW + CHIP_DONE_MS)).toEqual([]);
    const sessions = [{ id: 's1', title: 'Codex', state: 'done', status: 'done', updated_at: SAMPLED - 2 }];
    expect(ambient(presenceOf({ sessions }))).toEqual(['done']);
    expect(ambient(presenceOf({ sessions }), {}, null, NOW + CHIP_DONE_MS)).toEqual([]);
  });
});

describe('columnOf: her face', () => {
  it('troubled over asking over thinking over busy over her body', () => {
    const all = presenceOf({ role: role('running_tool', { body: { activity: 'sleep', mood: 'happy' } }), sessions: [ERROR_SESSION], pending: TWO_APPROVALS });
    expect(mood(all)).toBe('troubled');
    expect(mood({ ...all, sessions: [] })).toBe('asking');
    expect(mood({ ...all, sessions: [], pending: {} }, {}, barOf('thinking'))).toBe('thinking');
    expect(mood(presenceOf({ role: role('thinking') }))).toBe('thinking');
    expect(mood({ ...all, sessions: [], pending: {} })).toBe('busy');
    expect(mood(presenceOf({ role: role('idle', { body: { activity: 'sleep', mood: 'happy' } }) }))).toBe('asleep');
  });

  it('else her body\'s mood, calm without one', () => {
    for (const m of ['normal', 'happy', 'sad', 'surprised', 'sleepy', 'low']) expect(mood(presenceOf({ role: role('idle', { body: { activity: 'relax', mood: m } }) })), m).toBe(m);
    expect(mood(presenceOf())).toBe('normal');
    expect(mood(presenceOf({ role: role('idle', { body: { activity: 'idle', mood: 'furious' } }) }))).toBe('normal');
    expect(mood(null)).toBe('normal');
  });
});
