import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopAnchor, DesktopCommand, DesktopState, AgenticComplexBridge, PointerState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import type { AvatarStats } from '../../src/bridge/avatar';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { stubMatchMedia } from './mediaStub';

// The status column beside her (`#/chip`, its pure part in status-column.test.ts), and the bubble drawing no card for what it marks.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
});

const SAMPLED = 1_800_000_000;
const NOW = SAMPLED * 1000;
const role = (state: string, extra: Record<string, unknown> = {}) => ({ state, run_id: 'r1', since: SAMPLED - 300, doing: `正在 ${state}`, ...extra });
const presenceOf = (extra: Record<string, unknown> = {}) => ({ sampled_at: SAMPLED, proactive_speech: true, thought: null, role: role('idle'), ...extra });

/** BubbleRoot on the fake bridge, with presence, cards, `/feed` and commands pushed by the test. */
function mountBubble() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let presence: ((raw: unknown) => void) | null = null;
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  const commands = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => ((presence = cb), () => {}));
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => ((cards = cb), () => {}));
  const subscribe = vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (commands.add(cb), () => commands.delete(cb)));
  let onAnchor: ((a: DesktopAnchor) => void) | null = null;
  vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => ((onAnchor = cb), () => {}));
  let renders = 0;
  render(
    <Profiler id="bubble" onRender={() => void (renders += 1)}>
      <BubbleRoot />
    </Profiler>,
  );
  const send = (event: string, data: object) => flush(async () => feed.forEach((cb) => cb({ event, id: 'x', data: JSON.stringify(data) })));
  return {
    subscribe,
    renders: () => renders,
    anchor: (a: DesktopAnchor) => flush(async () => onAnchor?.(a)),
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    command: (c: DesktopCommand) => flush(async () => commands.forEach((cb) => cb(c))),
    line: (id: string, text: string) => send('line', { line_id: id, text_delta: text, final: false, cancelled: false, error: null, lane: 'character', reason: null }),
    accepted: (id: string) => send('turn_accepted', { line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false }),
    send,
  };
}

describe('the bubble opens only for something to read or answer', () => {
  it('shows 在想 once her turn is accepted, and her line fills the same card', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.accepted('u1');
    screen.getByText('思考中');
    const card = document.querySelector('[data-bubble]');
    expect(card).not.toBeNull();
    await b.line('u1', '我看看');
    screen.getByText('我看看');
    expect(document.querySelector('[data-bubble]')).toBe(card);
  });

  it('puts 在想 away with no error when her run stops to ask the user a question', async () => {
    vi.useFakeTimers();
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.accepted('u1');
    screen.getByText('思考中');
    await b.send('agent_run', { run_id: 'u1', phase: 'waiting_user', conversation_id: null, work_kind: 'foreground' });
    await b.send('line', { line_id: 'u1', text_delta: '', final: true, cancelled: false, error: null, lane: 'agent', reason: null });
    // The card fades out as after any line that leaves nothing to show.
    await flush(async () => vi.advanceTimersByTime(500));
    expect(screen.queryByText('思考中')).toBeNull();
    expect(screen.queryByText(/模型这次没有返回任何内容/)).toBeNull();
  });
});

const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  hidden: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1, backoff: null }, avatar: { state: 'running', pid: 2, backoff: null }, voice: 'on' }, plugins: ['light_ai'], ...extra,
});
const ANCHOR: DesktopAnchor = { panel: 'chip', state: 'settled', side: 'right', docked: null, far: false, toHead: { dx: -40, dy: 0 }, room: { width: 400, height: 400 } };

/** ChipRoot on the fake bridge, with presence, desktop state and anchor pushed by the test. */
function mountChip() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/chip';
  let presence: ((raw: unknown) => void) | null = null;
  let onState: ((s: DesktopState) => void) | null = null;
  let onAnchor: ((a: DesktopAnchor) => void) | null = null;
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => ((presence = cb), () => {}));
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((onState = cb), () => {}));
  vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => ((onAnchor = cb), () => {}));
  let onPointer: ((p: PointerState) => void) | null = null;
  vi.spyOn(bridge.window, 'onPointer').mockImplementation((cb) => ((onPointer = cb), () => {}));
  let cards: ((p: StackPayload) => void) | null = null;
  const feed = vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => ((cards = cb), () => {}));
  const stats = new Set<(s: Pick<AvatarStats, 'gpuLoad'>) => void>();
  vi.spyOn(bridge.avatar, 'onGpuLoad').mockImplementation((cb) => (stats.add(cb), () => void stats.delete(cb)));
  const fullStats = vi.spyOn(bridge.avatar, 'onStats');
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  let renders = 0;
  render(
    <Profiler id="chip" onRender={() => void (renders += 1)}>
      <ChipRoot />
    </Profiler>,
  );
  return {
    action,
    openMain,
    feed,
    renders: () => renders,
    anchor: (a: DesktopAnchor) => flush(async () => onAnchor?.(a)),
    statsReaders: () => stats.size,
    fullStats,
    stats: (gpuLoad: AvatarStats['gpuLoad']) => flush(async () => stats.forEach((cb) => cb({ gpuLoad }))),
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    pointer: (p: PointerState) => flush(async () => onPointer?.(p)),
    state: (s: Partial<DesktopState>) => flush(async () => onState?.(state(s))),
    push: (raw: unknown, s: Partial<DesktopState> = {}, a: DesktopAnchor = ANCHOR) =>
      flush(async () => {
        onAnchor?.(a);
        onState?.(state(s));
        presence?.(raw);
      }),
  };
}

const item = (key: string) => document.querySelector<HTMLElement>(`[data-surface-root="chip"] [data-item="${key}"]`);
const items = () => [...document.querySelectorAll<HTMLElement>('[data-surface-root="chip"] [data-item]')].map((el) => el.dataset.item);
const press = (key: string) => fireEvent.click(item(key)!.querySelector('button')!);
const tip = (key: string) => {
  fireEvent.mouseEnter(item(key)!);
  const text = screen.getByRole('tooltip').textContent;
  fireEvent.mouseLeave(item(key)!);
  return text;
};

describe('the status column page', () => {
  it('免打扰 on shows the moon in the state row; a click ends quiet and 开会 and tells her bubble', async () => {
    const c = mountChip();
    const bridge = getBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const notice = vi.spyOn(bridge.desktop, 'notice');
    await c.push(presenceOf());
    expect(items()).toEqual(['mood']);
    await c.push(presenceOf(), { quietUntil: NOW + 60 * 60_000 });
    expect(items()).toEqual(['mood', 'quiet']);
    expect(screen.getByRole('button', { name: '免打扰中' }).querySelector('svg')?.getAttribute('data-shape')).toBe('quiet');
    expect(tip('quiet')).toBe('点击结束免打扰');
    await flush(async () => void press('quiet'));
    expect(request.mock.calls.map((r) => [r[0], r[1], r[2]])).toEqual([['PUT', '/observation/quiet', { until: null }], ['PUT', '/observation/meeting', { on: false }]]);
    expect(notice.mock.calls).toEqual([['免打扰已结束']]);
    await c.push(presenceOf(), { meeting: true });
    expect(items()).toEqual(['mood', 'quiet']);
    expect(screen.getByRole('button', { name: '开会中' })).not.toBeNull();
    expect(tip('quiet')).toBe('点击结束开会免打扰');
  });

  it('unplugged is the plug alone, which restarts agentd; on her left the capsule side turns outward', async () => {
    const c = mountChip();
    const restart = vi.spyOn(getBridge().supervisor, 'restart').mockResolvedValue();
    await c.push({ offline: true });
    expect(items()).toEqual(['offline']);
    const mark = () => item('offline')?.querySelector('[data-stub="StatusMark"]');
    expect(mark()?.querySelector('svg')?.getAttribute('data-shape')).toBe('plug');
    expect(mark()?.hasAttribute('data-mirror')).toBe(false);
    const notice = vi.spyOn(getBridge().desktop, 'notice');
    await flush(async () => press('offline'));
    expect(restart).toHaveBeenCalledWith('agentd');
    expect(notice.mock.calls).toEqual([['正在重启后台服务…']]);
    await c.push({ offline: true }, {}, { ...ANCHOR, toHead: { dx: 220, dy: -36 } });
    expect(mark()?.hasAttribute('data-mirror')).toBe(true);
    expect(document.querySelector('[data-surface-root="chip"]')?.getAttribute('data-tip')).toBe('left');
  });

  it('reads her GPU load only while the column is drawn: docked or under her open buttons, nothing is read', async () => {
    const c = mountChip();
    await c.push(presenceOf());
    expect(c.statsReaders()).toBe(1);
    await c.stats('background');
    expect(items()).toEqual(['mood', 'load']);
    // The per-second frame stats are not needed for the one value the column shows.
    expect(c.fullStats).not.toHaveBeenCalled();
    await c.push(presenceOf(), {}, { ...ANCHOR, state: 'docked', docked: 'hidden' });
    expect(c.statsReaders()).toBe(0);
    await c.push(presenceOf(), { dock: { open: true, side: 'right', compact: false } });
    expect(c.statsReaders()).toBe(0);
    await c.push(presenceOf());
    expect(c.statsReaders()).toBe(1);
  });

  it('keeps a ritual whose claim failed', async () => {
    const c = mountChip();
    c.action.mockRejectedValue(new Error('busy'));
    await c.push(presenceOf({ ritual: { kind: 'birthday', since: SAMPLED } }));
    await flush(async () => press('ritual'));
    expect(item('ritual')).not.toBeNull();
  });

  it('marks a listening voice card, and lights the eye with a screen read\'s title for 2 s', async () => {
    vi.useFakeTimers();
    const c = mountChip();
    await c.push(presenceOf({ observation: { paused: false, active: true } }));
    expect(items()).toEqual(['mood', 'watching']);
    expect(tip('watching')).toBe('观察桌面');
    const look = { id: 'look-1', kind: 'notice', variant: 'look', at: NOW, title: '已识读：Xcode — AppDelegate.swift' } as const;
    const voice = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: NOW, phase: 'listening', title: '正在录音' } as const;
    await c.cards([look, voice]);
    expect(items()).toEqual(['mood', 'listening', 'watching']);
    expect(screen.getByRole('img', { name: '录音中' })).not.toBeNull();
    expect(item('watching')?.querySelector('[data-flash]')).not.toBeNull();
    expect(tip('watching')).toBe('已识读：Xcode — AppDelegate.swift');
    await flush(async () => vi.advanceTimersByTime(2000));
    expect(item('watching')?.querySelector('[data-flash]')).toBeNull();
    expect(tip('watching')).toBe('观察桌面');
  });
});

// The shell sends each `/feed` event once per subscription into the page.
describe('one /feed subscription per page', () => {
  it('the status column, with its ritual, line and stack, opens one', async () => {
    const c = mountChip();
    await c.push(presenceOf());
    expect(c.feed).toHaveBeenCalledTimes(1);
  });

  it('the bubble, with its line and stack, opens one and hears her line on it', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.accepted('u1');
    expect(b.subscribe).toHaveBeenCalledTimes(1);
    screen.getByText('思考中');
  });
});

// Chromium runs a transform animation on the compositor for an HTML box, not for a shape inside an SVG.
it('turns the working mark\'s whole glyph, not a shape inside it', async () => {
  const c = mountChip();
  await c.push(presenceOf({ role: role('running_tool') }));
  const spin = item('working')?.querySelector('[data-spin]');
  expect(spin?.tagName.toLowerCase()).toBe('svg');
  expect(spin?.getAttribute('data-shape')).toBe('working');
});

// Native pushes the anchor as her head moves; the pages draw only its dock, side and the direction to her head.
describe('an anchor push that moves nothing the page draws', () => {
  it('does not render the status column again', async () => {
    const c = mountChip();
    await c.push(presenceOf());
    const before = c.renders();
    await c.anchor({ ...ANCHOR, toHead: { dx: -52, dy: 14 } });
    expect(c.renders()).toBe(before);
    await c.anchor({ ...ANCHOR, toHead: { dx: 60, dy: 14 } });
    expect(c.renders()).toBe(before + 1);
    expect(document.querySelector('[data-surface-root="chip"]')?.getAttribute('data-tip')).toBe('left');
  });

  it('does not render the bubble again', async () => {
    const b = mountBubble();
    const settled: DesktopAnchor = { ...ANCHOR, panel: 'bubble', toHead: { dx: -120, dy: 30 } };
    await b.anchor(settled);
    await b.presence(presenceOf());
    await b.accepted('u1');
    const before = b.renders();
    await b.anchor({ ...settled, toHead: { dx: -132, dy: 22 } });
    expect(b.renders()).toBe(before);
    await b.anchor({ ...settled, docked: 'hidden' });
    expect(document.querySelector('[data-surface-root="bubble"]')?.getAttribute('data-docked')).toBe('hidden');
  });
});

// Native pushes the pointer up to 30 times a second while it is over the column's window and she walks.
describe('the pointer pushed by native', () => {
  it('hit-tests the marks only while it is inside the panel', async () => {
    const c = mountChip();
    await c.push(presenceOf(), { quietUntil: NOW + 60 * 60_000 });
    const root = document.querySelector<HTMLElement>('[data-surface-root="chip"]')!;
    vi.spyOn(item('quiet')!, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 40, width: 40, height: 40 }));
    const query = vi.spyOn(root, 'querySelectorAll');
    const marks = () => query.mock.calls.filter(([s]) => s === '[data-item]').length;
    await c.pointer({ x: 20, y: 60, inside: false });
    await c.pointer({ x: 21, y: 60, inside: false });
    expect(marks()).toBe(0);
    await c.pointer({ x: 20, y: 60, inside: true });
    expect(screen.getByRole('tooltip').textContent).toBe('点击结束免打扰');
    await c.pointer({ x: 20, y: 10, inside: true });
    expect(screen.queryByRole('tooltip')).toBeNull();
    await c.pointer({ x: 20, y: 60, inside: true });
    await c.pointer({ x: 400, y: 60, inside: false });
    expect(screen.queryByRole('tooltip')).toBeNull();
    const seen = marks();
    await c.pointer({ x: 401, y: 60, inside: false });
    expect(marks()).toBe(seen);
  });
});

// Native pushes the whole desktop state at each clause of her voice and each open of her hover buttons.
describe('a desktop state push that changes nothing the status column draws', () => {
  it('does not render the status column again', async () => {
    const c = mountChip();
    await c.push(presenceOf());
    const before = c.renders();
    await c.state({ playback: { u1: 'playing' } });
    await c.state({ playback: { u1: 'ended' }, dock: { open: false, side: 'left', compact: true } });
    expect(c.renders()).toBe(before);
    await c.state({ unread: { count: 1, text: '你好。' } });
    expect(c.renders()).toBe(before + 1);
    expect(items()).toContain('unread');
  });
});
