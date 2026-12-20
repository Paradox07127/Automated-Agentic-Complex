// 每日简报 · 日: what the figures, the side lists and 这一天发生的事 say about the day on screen.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { dayKey, formatClock, type PendingItem } from '../../src/domain';
import type { WireBriefError } from '../../src/domain/wire';
import type { BriefClip, BriefDay } from '../../src/pages/overview/briefDay';
import { DayView, type DayViewProps } from '../../src/pages/overview/DayView';
import { ErrorSheet } from '../../src/pages/overview/ErrorSheet';
import { dayEvents, type EventInput } from '../../src/pages/overview/events';
import { clock } from '../../src/pages/overview/load';
import type { DayConv } from '../../src/pages/overview/loadBrief';
import { ClipRows } from '../../src/pages/overview/Parts';
import { md, shift } from '../../src/pages/overview/stats';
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
  return render(<DayView day={day} isToday={day.date === today()} avg={null} events={[]} side="her" onSide={() => {}} go={() => {}} onErrors={() => {}} {...over} />);
}

const events = (day: BriefDay, over: Partial<EventInput> = {}) => dayEvents({ day, done: [], pending: [], convs: [], dev: false, ...over });

const block = (label: string) => screen.getByRole('group', { name: new RegExp(`^${label}`) });

const approval = (over: Record<string, unknown>) => ({ kind: 'approval', id: 'a-1', task_id: null, title: 'rm -rf build', source: 'Codex', since: clock(), generation: 1, approval_kind: 'tool', dangerous: false, ...over }) as unknown as PendingItem;

describe('每日简报 · 日 figures', () => {
  it('compares a past day with the day before it, and today with yesterday', async () => {
    draw(await read(shift(today(), -3)));
    expect(block('已完成任务').textContent).toContain('较前一日');
    expect(block('已完成任务').textContent).not.toContain('较昨日');
    cleanup();
    draw(await read(today()));
    expect(block('已完成任务').textContent).toContain('较昨日');
  });

  it('shows her spoken time on a row of its own, under a minute in seconds, and none on the reply row', async () => {
    const day = await read(today());
    draw({ ...day, items: { ...day.items, voice: { ...day.items.voice, enabled: true, today: 20 } } });
    expect(screen.getByText('说出声的').parentElement!.textContent).toBe('说出声的20s');
    expect(screen.getByText('对话回复').nextElementSibling!.textContent).toBe('');
  });

  it('has no spoken row while voice is off', async () => {
    const day = await read(today());
    draw({ ...day, items: { ...day.items, voice: { ...day.items.voice, enabled: false, today: 20 } } });
    expect(screen.queryByText('说出声的')).toBeNull();
  });

  it('gives the full text as hover text on a row and a figure, above the clipped spans', async () => {
    const day = await read(today());
    const list = events(day, { pending: [approval({})] });
    const { container } = draw(day, { events: list });
    const ask = list.find((e) => e.kind === 'ask')!;
    const button = container.querySelector('[data-kind="ask"] button')!;
    expect(button.getAttribute('title')).toBe(`${ask.who} ${ask.title} ${ask.note}`);
    const err = block('异常');
    const note = [...err.querySelectorAll('span[title]')].at(-1)!.getAttribute('title');
    expect(note).toBeTruthy();
    expect(err.querySelector('button')!.getAttribute('title')).toBe(note);
  });

  it('says page text is off when window text is on but sites are not recorded', async () => {
    const day = await read(today());
    draw({ ...day, switches: { ...day.switches, read: true, sites: false }, focus: { ...day.focus, sites: [] } }, { side: 'apps' });
    expect(screen.getByText('请在「设置 › 隐私」中开启「允许读取网页正文」，开启后将记录访问网站。')).toBeTruthy();
  });
});

describe('每日简报 · 日 side lists', () => {
  it('starts each side tab on a list of its own', async () => {
    const day = await read(today());
    const { rerender, container } = draw(day);
    const list = () => container.querySelector('section[aria-label="这一天"]')!.lastElementChild!;
    const before = list();
    rerender(<DayView day={day} isToday avg={null} events={[]} side="clips" onSide={() => {}} go={() => {}} onErrors={() => {}} />);
    expect(list()).not.toBe(before);
    expect(list().scrollTop).toBe(0);
  });

  it('names a clip without a name as an unknown action, and its key only in 开发者模式', () => {
    const clip: BriefClip = { key: 'A_clip_raw_key', label: 'A_clip_raw_key', plays: 2, seconds: 30 };
    setDevMode(false);
    const { container } = render(<ClipRows clips={[clip]} />);
    expect(screen.getByText('未知动作')).toBeTruthy();
    expect(container.innerHTML).not.toContain('A_clip_raw_key');
    cleanup();
    setDevMode(true);
    render(<ClipRows clips={[clip]} />);
    expect(screen.getByText('A_clip_raw_key')).toBeTruthy();
  });
});

describe('这一天发生的事', () => {
  it('dates a request still open since yesterday', async () => {
    const day = await read(today());
    const since = new Date(`${shift(today(), -1)}T18:00:00`).getTime();
    const { container } = draw(day, { events: events(day, { pending: [approval({ since })] }) });
    const cell = container.querySelector('[data-kind="ask"] .num')!;
    expect(cell.textContent).toBe(`${md(shift(today(), -1))} ${formatClock(since)}`);
  });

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

  it('keeps a delivered reminder on the day beside one still ahead', async () => {
    const day = await read(today());
    const at = (h: number) => new Date(`${today()}T${String(h).padStart(2, '0')}:00:00`).getTime() / 1000;
    const rems = events({ ...day, reminders: [{ title: '站会', due_at: at(9), state: 'fulfilled' }, { title: '交周报', due_at: at(23), state: 'armed' }] }).filter((e) => e.kind === 'rem');
    expect(rems.map((e) => [e.title, e.note])).toEqual([
      ['站会', '已提醒'],
      ['交周报', '未到时间'],
    ]);
    expect(rems[0]!.land).toBe('reminders');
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
