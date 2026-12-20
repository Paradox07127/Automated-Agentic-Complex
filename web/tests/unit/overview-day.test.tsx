// 每日简报 · 日: what the figures, the side lists and 这一天发生的事 say about the day on screen.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { dayKey, type PendingItem } from '../../src/domain';
import type { WireBriefError } from '../../src/domain/wire';
import i18n from '../../src/i18n';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { DayView, type DayViewProps } from '../../src/pages/overview/DayView';
import { ErrorSheet } from '../../src/pages/overview/ErrorSheet';
import { dayEvents, type EventInput } from '../../src/pages/overview/events';
import { clock } from '../../src/pages/overview/load';
import type { DayConv } from '../../src/pages/overview/loadBrief';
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

// The day view is where the brief she wrote is read; a rebuild of the page once dropped it and left the model call unseen.
it('shows the observation brief she wrote about the day on screen', async () => {
  const day = { ...(await read('2026-10-28')), date: '2026-10-28' };
  draw(day, { isToday: false });
  expect(await screen.findByText('在改预算报告')).toBeTruthy();
  expect(screen.getByRole('region', { name: '观察日报 │ 10.28' })).toBeTruthy();
});
