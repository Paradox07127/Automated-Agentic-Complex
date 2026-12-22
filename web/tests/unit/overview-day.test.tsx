// 每日简报 · 日: what the figures, the side lists and 这一天发生的事 say about the day on screen.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { dayKey, type PendingItem } from '../../src/domain';
import type { WireBriefError } from '../../src/domain/wire';
import type { Task } from '../../src/domain/work';
import i18n from '../../src/i18n';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { DayView, type DayViewProps } from '../../src/pages/overview/DayView';
import { ErrorSheet } from '../../src/pages/overview/ErrorSheet';
import { dayEvents, type EventInput } from '../../src/pages/overview/events';
import { clock } from '../../src/pages/overview/load';
import { readConvs, type DayConv } from '../../src/pages/overview/loadBrief';
import { dayStart, shift } from '../../src/pages/overview/stats';
import { setDevMode } from '../../src/shell/devMode';

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const today = () => dayKey(clock());
const read = async (date: string) => (await getBridge().agentd.request<BriefDay>('GET', `/brief/day?date=${date}`)).body!;

function draw(day: BriefDay, over: Partial<DayViewProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DayView day={day} isToday={day.date === today()} avg={null} events={[]} side="her" onSide={() => {}} go={() => {}} onErrors={() => {}} {...over} />
    </QueryClientProvider>,
  );
}

const events = (day: BriefDay, over: Partial<EventInput> = {}) => dayEvents({ day, done: [], pending: [], convs: [], dev: false, ...over });

const approval = (over: Record<string, unknown>) => ({ kind: 'approval', id: 'a-1', task_id: null, title: 'rm -rf build', source: 'Codex', since: clock(), generation: 1, approval_kind: 'tool', dangerous: false, ...over }) as unknown as PendingItem;

it('shows spoken duration apart from reply counts only when voice is on', async () => {
  const day = await read(today());
  const report = (enabled: boolean) => ({ ...day, items: { ...day.items, voice: { ...day.items.voice, enabled, today: 20 } } });
  const shown = draw(report(true));
  expect(screen.getByText('说出声的').parentElement!.textContent).toContain('20s');
  expect(screen.getByText('对话回复').parentElement!.textContent).not.toContain('20s');
  shown.unmount();
  draw(report(false));
  expect(screen.queryByText('说出声的')).toBeNull();
});

describe('这一天发生的事', () => {
  it('marks a dangerous approval', async () => {
    const day = await read(today());
    const { container } = draw(day, { events: events(day, { pending: [approval({ dangerous: true })] }) });
    const row = [...container.querySelectorAll('[data-kind="ask"]')].find((r) => r.querySelector('button'))!;
    expect(row.getAttribute('data-tone')).toBe('err');
    expect(row.querySelector('button')!.getAttribute('aria-label')).toContain('危险');
  });

  it('labels a question that asks for an approval as an approval', async () => {
    const day = await read(today());
    const q = { ...approval({}), kind: 'question', interaction_kind: 'approval', revision: 1 } as unknown as PendingItem;
    const ask = events(day, { pending: [q] }).find((e) => e.kind === 'ask')!;
    expect(ask.who).toBe('待批准');
  });

  it('says a reminder that never went off was missed, not reminded', async () => {
    const day = await read(today());
    const rem = events({ ...day, reminders: [{ title: '交周报', due_at: clock() / 1000, state: 'missed' }] }).find((e) => e.kind === 'rem')!;
    expect(rem.note).not.toBe(i18n.t('overview:events.note.reminded'));
    expect(rem.note).toBe(i18n.t('overview:events.note.missed'));
  });

  it('lists no conversation that had no turn that day', async () => {
    const day = await read(today());
    const conv: DayConv = { id: 'conv-x', title: '改名后的话题', busy: false, updated_at: clock(), turn_count: 4, turns: [], last: null };
    expect(events(day, { convs: [conv] }).filter((e) => e.kind === 'talk')).toEqual([]);
  });

  it('shows an error reason in words, and the raw reason only in 开发者模式', async () => {
    const day = await read(today());
    const base: WireBriefError = { kind: 'session', id: 's1', at: day.errors[0]?.at ?? clock() / 1000, title: null, reason: 'error', task_id: null, run_id: null, turn_id: null, trace_id: null, session_id: 's1' };
    const raw = { ...base, id: 's2', reason: 'Traceback: KeyError boom' };
    const notes = (dev: boolean) => events({ ...day, errors: [base, raw] }, { dev }).filter((e) => e.kind === 'err').map((e) => e.note);
    const [plain, other] = notes(false);
    expect(plain).not.toBe('error');
    expect(plain).toBeTruthy();
    expect(other).not.toContain('boom');
    expect(other).toBeTruthy();
    expect(notes(true)[1]).toContain('Traceback: KeyError boom');

    setDevMode(false);
    render(<ErrorSheet errors={[base, raw]} isToday go={() => {}} onClose={() => {}} />);
    const sheet = document.body.textContent ?? '';
    expect(sheet).not.toContain('boom');
    expect(sheet).not.toMatch(/│ error\b/);
    expect(sheet).toContain(other!);
    cleanup();
    setDevMode(true);
    render(<ErrorSheet errors={[raw]} isToday go={() => {}} onClose={() => {}} />);
    expect(document.body.textContent).toContain('Traceback: KeyError boom');
  });
});

describe('the conversations of a day', () => {
  const D = () => shift(today(), -3);
  /** Seconds at `h` o'clock of `date`. */
  const at = (date: string, h: number, m = 0) => new Date(dayStart(date)).setHours(h, m) / 1000;
  const noon = (date: string) => new Date(dayStart(date)).setHours(12);
  const conv = (id: string, created: number, updated: number) => ({ id, character_id: 'c', title: id, preview: '', pinned: false, archived: false, revision: 1, created_at: created, updated_at: updated, turn_count: 1, active: false });
  const turn = (id: number, start: number) => ({ id, started_at: start, ended_at: start + 30, reply: 'ok' });
  /** agentd's /conversations and its turn pages, newest page first, `before` the cursor of the next older page. */
  function serve(convs: ReturnType<typeof conv>[], pages: (id: string, before: string | null) => { turns: unknown[]; before: number | null }) {
    return vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (_m, path) => {
      if (path === '/conversations') return { status: 200, body: { character: 'c', conversations: convs, busy: false } } as never;
      const [, id, before] = /^\/conversations\/([^/]+)\/turns(?:\?before=(\d+))?/.exec(path)!;
      return { status: 200, body: pages(id!, before ?? null) } as never;
    });
  }
  afterEach(() => vi.restoreAllMocks());

  it('keeps a conversation that went on the day after, with the turns of the day asked', async () => {
    serve([conv('c1', at(D(), 9), at(shift(D(), 1), 10))], () => ({ turns: [turn(1, at(D(), 9)), turn(2, at(shift(D(), 1), 10))], before: null }));
    const convs = (await readConvs(noon(D())))!;
    expect(convs.map((c) => c.id)).toEqual(['c1']);
    expect(convs[0]!.turns.map((x) => x.t0)).toEqual([at(D(), 9) * 1000]);
  });

  it('reads every conversation of the day and all of its turn pages', async () => {
    const convs = Array.from({ length: 9 }, (_, i) => conv(`c${i}`, at(D(), 8), at(D(), 9 + i)));
    serve(convs, (id, before) => {
      if (id !== 'c0') return { turns: [turn(1, at(D(), 9))], before: null };
      // 130 turns that day, 1 a minute from 08:00; agentd answers the newest 100 first.
      const all = Array.from({ length: 130 }, (_, i) => turn(i + 1, at(D(), 8, i)));
      return before == null ? { turns: all.slice(30), before: 31 } : { turns: all.slice(0, 30), before: null };
    });
    const out = (await readConvs(noon(D())))!;
    expect(out).toHaveLength(9);
    expect(out.find((c) => c.id === 'c0')!.turns).toHaveLength(130);
  });
});

describe('观察日报 of a past day', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the failed brief of the day on screen, not the newest failed one', async () => {
    const day = await read(today());
    const D = shift(today(), -5);
    const latest = shift(today(), -1);
    const attempt = (id: string, date: string) => ({ id, state: 'failed', period: 'daily', date, timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 0, attempts: 2, error_code: 'timeout', validation_path: null, retry_at: null, automatic_retry: false, can_retry: true });
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (m, path, ...rest) =>
      m === 'GET' && path === '/observation/briefs' ? ({ status: 200, body: { reports: [], attempts: [attempt('a-new', latest), attempt('a-d', D)] } } as never) : real(m, path, ...rest),
    );
    draw({ ...day, date: D });
    const health = await screen.findByRole('status', { name: i18n.t('observe:health.label') });
    expect(health.textContent).toContain('10月24日');
    expect(health.textContent).not.toContain('10月28日');
  });
});

it('counts a single quiet spell or mask in the singular in English', async () => {
  await i18n.changeLanguage('en');
  try {
    expect(i18n.t('overview:stats.quiet.sum.pause', { count: 1, time: '5m' })).toBe('Observing paused 1 time · 5m');
    expect(i18n.t('overview:stats.quiet.sum.meeting', { count: 1, time: '5m' })).toBe('Meeting quiet 1 time · 5m');
    expect(i18n.t('overview:stats.masked.total', { count: 1 })).toBe('Masked 1 time');
    expect(i18n.t('overview:stats.quiet.sum.pause', { count: 2, time: '5m' })).toBe('Observing paused 2 times · 5m');
  } finally {
    await i18n.changeLanguage('zh-Hans');
  }
});

it('names a finished task\'s delivered files with the count word and plural of their kind', async () => {
  const day = await read(today());
  const done = (...names: string[]) => ({ id: 't-1', title: '周报', updated_at: clock(), delivery: { redacted: false, artifacts: names.map((name) => ({ name })) } }) as unknown as Task;
  const note = (...names: string[]) => events(day, { done: [done(...names)] }).find((e) => e.kind === 'done')!.note;
  expect(note('a.png', 'b.png')).toBe('交付 2 张图片');
  await i18n.changeLanguage('en');
  try {
    expect(note('a.pdf')).toBe('Delivered 1 document');
    expect(note('a.png', 'b.png')).toBe('Delivered 2 images');
  } finally {
    await i18n.changeLanguage('zh-Hans');
  }
});

// The day view is where the brief she wrote is read; a rebuild of the page once dropped it and left the model call unseen.
it('shows the observation brief she wrote about the day on screen', async () => {
  const day = { ...(await read('2026-10-28')), date: '2026-10-28' };
  draw(day, { isToday: false });
  expect(await screen.findByText('在改预算报告')).toBeTruthy();
  expect(screen.getByRole('region', { name: '观察日报 │ 10.28' })).toBeTruthy();
});
