// 日志's line list and 对话轮次's turn list, drawn alone.
import { createRef } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentdCallError } from '../../src/bridge/agentd';
import type { WireTraceTurn } from '../../src/domain/wire';
import { errText } from '../../src/features/error/errText';
import { LaneView } from '../../src/pages/trace/LaneView';
import { DEFAULT_LEVELS, type LogFilters, LogView } from '../../src/pages/trace/LogView';
import type { Turn } from '../../src/pages/trace/steps';
import { TurnDetail } from '../../src/pages/trace/TurnDetail';
import { TurnList, type TurnListProps } from '../../src/pages/trace/TurnList';
import type { Logs, Seq } from '../../src/pages/trace/useLogs';

afterEach(() => cleanup());

const AT = new Date(2026, 10, 23, 12, 0, 0).getTime();
const seqLine = (n: number, p: Partial<Seq> = {}): Seq => ({ source: 'agentd', off: n * 10, at: AT + n * 1000, level: 'info', text: `line ${n}`, more: [], turn: null, seq: n, key: `k${n}`, ...p });
const logsOf = (lines: Seq[]): Logs => ({ status: 'ok', error: null, sources: [{ id: 'agentd', file: 'agentd.log', bytes: 100, mtime: null, exists: true }], dirs: null, lines,
  last: lines.at(-1)?.seq ?? 0, truncated: new Set(), retry: () => {} });
const F: LogFilters = { on: null, levels: DEFAULT_LEVELS, q: '', win: null, follow: true, pausedAt: 0 };

function logView(logs: Logs, f = F, onF = vi.fn(), onSelect = vi.fn()) {
  return <LogView logs={logs} f={f} sel={new Set()} now={AT} searchRef={createRef()} turnNo={() => null} onF={onF} onSelect={onSelect} onTurn={() => {}} onCopy={() => {}} />;
}

/** The list's scroll box with a fixed height, as jsdom lays nothing out. */
function box(top: number) {
  const el = screen.getByRole('log', { name: '日志行' });
  const pos = { top };
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 900 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 300 });
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => pos.top, set: (v: number) => { pos.top = v; } });
  return { el, pos };
}

describe('日志 line list', () => {
  it('follows the tail when a full buffer drops its oldest line for a new one', () => {
    const lines = Array.from({ length: 5 }, (_, i) => seqLine(i + 1));
    const r = render(logView(logsOf(lines)));
    const { pos } = box(0);
    r.rerender(logView(logsOf([...lines.slice(1), seqLine(6)])));
    expect(pos.top).toBe(900);
  });

  it('stops following when the list is scrolled up without the wheel, not when it sits at the bottom', () => {
    const onF = vi.fn();
    render(logView(logsOf([seqLine(1), seqLine(2)]), F, onF));
    const { el, pos } = box(600);
    fireEvent.scroll(el);
    expect(onF).not.toHaveBeenCalled();
    pos.top = 200;
    fireEvent.scroll(el);
    expect(onF).toHaveBeenCalledWith({ follow: false, pausedAt: 2 });
  });

  it('counts as new only the paused lines the filters would show', () => {
    const lines = [seqLine(1), seqLine(2, { level: 'dbg' }), seqLine(3), seqLine(4, { level: 'dbg' })];
    render(logView(logsOf(lines), { ...F, follow: false, pausedAt: 1 }));
    expect(screen.getByRole('button', { name: /已暂停/ }).textContent).toContain('新增 1 行');
  });

  it('folds only lines alike in continuation and day, and picks every line a folded row holds', () => {
    const night = new Date(2026, 10, 23, 23, 59).getTime();
    const lines = [
      seqLine(1, { text: 'boom', more: ['at a'] }), seqLine(2, { text: 'boom', more: ['at b'] }),
      seqLine(3, { text: 'same' }), seqLine(4, { text: 'same' }),
      seqLine(5, { text: 'night', at: night }), seqLine(6, { text: 'night', at: night + 120_000 }),
    ];
    const onSelect = vi.fn();
    render(logView(logsOf(lines), F, vi.fn(), onSelect));
    const rows = [...screen.getByRole('log', { name: '日志行' }).querySelectorAll('[data-key]')];
    expect(rows.map((x) => x.getAttribute('data-key'))).toEqual(['k1', 'k2', 'k4', 'k5', 'k6']);
    fireEvent.mouseDown(rows[2]!);
    expect(onSelect).toHaveBeenCalledWith(['k3', 'k4'], false);
  });
});

const turnRow = (i: number, head = `Turn ${i}`): WireTraceTurn => ({ trace_id: `t${i}`, turn_id: `u${i}`, source: 'text', head, len: head.length, producers: ['agentd'],
  started_at: new Date(AT - i * 60_000).toISOString(), result: 'ok', duration_ms: 900, provider: null, account_label: null, model: null, error_code: null, turn_state: null,
  turn_outcome: null, conversation_id: null });

function turnList(rows: WireTraceTurn[], p: Partial<TurnListProps> = {}) {
  const noOf = new Map(rows.map((r, i) => [r.turn_id, rows.length - i]));
  return <TurnList rows={rows} noOf={noOf} sel={null} st="ok" q="" group="all" res="all" searchRef={createRef()} onQ={() => {}} onGroup={() => {}} onRes={() => {}}
    onPick={() => {}} onRetry={() => {}} onChat={() => {}} {...p} />;
}

describe('对话轮次 turn list', () => {
  it('draws the picked turn even when it lies past the first page, and scrolls to it when the rows come after the link', () => {
    const rows = Array.from({ length: 50 }, (_, i) => turnRow(i + 1));
    const into = vi.fn();
    Element.prototype.scrollIntoView = function (this: Element) { into(this.getAttribute('data-turn')); };
    try {
      const r = render(turnList([], { sel: 'u45', st: 'loading' }));
      r.rerender(turnList(rows, { sel: 'u45' }));
      expect(screen.getByRole('option', { selected: true }).getAttribute('data-turn')).toBe('u45');
      expect(into).toHaveBeenCalledWith('u45');
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('finds a turn by its opening text in any letter case', () => {
    render(turnList([turnRow(1, 'Weather today?'), turnRow(2, '你好')], { q: 'weather' }));
    expect(screen.getAllByRole('option').map((x) => x.getAttribute('data-turn'))).toEqual(['u1']);
  });

  it('says why the turns could not be read; only a stopped service gets the restart hint', () => {
    const busy = new AgentdCallError(503, 'service_unavailable', undefined, null, 'down');
    const r = render(turnList([], { st: 'error', error: busy }));
    expect(screen.queryByText(/重启/)).toBeNull();
    expect(screen.getByText(errText(busy))).toBeTruthy();
    r.rerender(turnList([], { st: 'error', error: new AgentdCallError(0, 'offline', undefined, null, 'offline') }));
    expect(screen.getByText(/请在「诊断 › 总览」重启/)).toBeTruthy();
  });

  it('calls a turn the user stopped 已取消, as the chat does, and one cut off otherwise 已中断', () => {
    render(turnList([{ ...turnRow(1), result: 'interrupted', turn_state: 'cancelled' }, { ...turnRow(2), result: 'interrupted', turn_state: 'interrupted' }]));
    expect(screen.getAllByRole('option').map((x) => x.querySelector('[data-sign]')?.textContent)).toEqual(['已取消', '已中断']);
  });

  it('titles a touch or proactive turn by its source, not by her <event> cue, in the list and the detail', () => {
    const cue = '<event kind="tap" region="head" count="1">\n管理员摸了摸你的头\n</event>\n回应一句';
    const tap = { ...turnRow(1, cue.slice(0, 8)), source: 'tap', len: cue.length };
    const proactive = { ...turnRow(2, cue.slice(0, 8)), source: 'proactive', len: cue.length };
    render(turnList([tap, proactive]));
    expect(screen.getAllByRole('option').map((x) => x.firstElementChild?.textContent)).toEqual(['触碰交互', '主动发起']);
    cleanup();
    const turn: Turn = { steps: [], total: 0, ttft: null, tokens: null, cost: null, model: null, stop: null, code: null, input: cue, events: [] };
    render(<TurnDetail row={tap} no={1} turn={turn} st="ok" emptyText="" convTitle={null} related={[]} onRetry={() => {}} onOpenChat={null} onLogs={() => {}} onCopy={() => {}} />);
    expect(screen.queryByText(/<event/)).toBeNull();
    expect(screen.getByTitle('触碰交互')).toBeTruthy();
  });

  const plainTurn: Turn = { steps: [], total: 0, ttft: null, tokens: null, cost: null, model: null, stop: null, code: null, input: null, events: [] };
  const detail = (row: WireTraceTurn) => <TurnDetail row={row} no={1} turn={plainTurn} st="ok" emptyText="" convTitle={null} related={[]} onRetry={() => {}} onOpenChat={null} onLogs={() => {}} onCopy={() => {}} />;

  it('names the whole trace id in the detail head; only the column\'s end cuts it', () => {
    render(detail({ ...turnRow(1), trace_id: 'tr-0123456789' }));
    expect(screen.getByTitle('trace tr-0123456789').textContent).toBe('trace tr-0123456789');
  });

  it('keeps the head band\'s small print clear of the band\'s end block', () => {
    const { container } = render(detail(turnRow(1)));
    const small = [...container.querySelectorAll('svg text')].find((x) => x.textContent?.includes('RUN RECORD'))!;
    // The band's grey end block starts at x = 296.
    expect(Number(small.getAttribute('x')) + Number(small.getAttribute('textLength') ?? Infinity)).toBeLessThanOrEqual(296);
  });
});

describe('事件线 drawn alone', () => {
  it('says why the events could not be read; only a stopped service gets the restart hint', () => {
    const busy = new AgentdCallError(503, 'service_unavailable', undefined, null, 'down');
    const lanes = (error: unknown) => <LaneView events={[]} st="error" error={error} now={AT} onRetry={() => {}} />;
    const r = render(lanes(busy));
    expect(screen.getByText('无法读取该时段的事件')).toBeTruthy();
    expect(screen.getByText(errText(busy))).toBeTruthy();
    r.rerender(lanes(new AgentdCallError(0, 'offline', undefined, null, 'offline')));
    expect(screen.getByText(/请在「诊断 › 总览」重启/)).toBeTruthy();
  });

  const pointer = (id: string, msBack: number) => ({ event_id: id, trace_id: 't', causation_id: null, kind: 'signal.changed', status: 'ok', producer: 'agentd',
    t_wall: new Date(AT - msBack).toISOString(), attrs: { source: 'pointer' } });
  const tops = () => [...document.querySelectorAll<HTMLElement>('[data-id]')].map((x) => x.style.top);

  it('stacks marks less than 12 px apart on the drawn track, whatever its width', () => {
    // 6 s of the 5-minute range on a 500 px track: 10 px.
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
    try {
      render(<LaneView events={[pointer('a', 100_000), pointer('b', 94_000)]} st="ok" now={AT} onRetry={() => {}} />);
      const [a, b] = tops();
      expect(a).not.toBe(b);
    } finally {
      width.mockRestore();
    }
  });

  it('puts stacked sub-rows 24 px apart, the height of a mark\'s hit area', () => {
    render(<LaneView events={[pointer('a', 100_000), pointer('b', 100_000)]} st="ok" now={AT} onRetry={() => {}} />);
    const [a, b] = tops().map(parseFloat);
    expect(b! - a!).toBe(24);
  });
});

/** The window loses focus (`focused` false) or gets it back, as another app comes to the front. */
function focus(focused: boolean) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  act(() => void window.dispatchEvent(new Event(focused ? 'focus' : 'blur')));
}

describe('moving stripes out of focus', () => {
  afterEach(() => vi.restoreAllMocks());

  it('日志 holds the shown sources\' stripes while the window has no focus, and runs them again with it', () => {
    focus(true);
    render(logView(logsOf([seqLine(1)])));
    const rail = document.querySelector('aside')!;
    expect(rail.hasAttribute('data-hidden')).toBe(false);
    focus(false);
    expect(rail.hasAttribute('data-hidden')).toBe(true);
    focus(true);
    expect(rail.hasAttribute('data-hidden')).toBe(false);
  });

  it('对话轮次 holds the picked turn\'s stripes while the window has no focus, and runs them again with it', () => {
    const css = readFileSync(join(process.cwd(), 'src/pages/trace/List.module.css'), 'utf8');
    expect(css).toMatch(/\.scroll\[data-hidden\] \.tr\[aria-selected='true'\]::after \{\s*animation-play-state: paused;/);
    focus(true);
    render(turnList([turnRow(1), turnRow(2)], { sel: 'u1' }));
    const list = screen.getByRole('listbox');
    expect(list.hasAttribute('data-hidden')).toBe(false);
    focus(false);
    expect(list.hasAttribute('data-hidden')).toBe(true);
    focus(true);
    expect(list.hasAttribute('data-hidden')).toBe(false);
  });
});
