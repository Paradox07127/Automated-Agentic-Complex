import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopAnchor, DesktopCommand, DesktopState, AgenticComplexBridge, PointerState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { stackScenario } from '../../src/mock/stack';
import { navRoute } from '../../src/shell/nav';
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
const THOUGHT = { id: 't1', text: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看', reason: 'error', at: SAMPLED, session_id: null };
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
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => feed.delete(cb)));
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (commands.add(cb), () => commands.delete(cb)));
  render(<BubbleRoot />);
  const send = (event: string, data: object) => flush(async () => feed.forEach((cb) => cb({ event, id: 'x', data: JSON.stringify(data) })));
  return {
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    command: (c: DesktopCommand) => flush(async () => commands.forEach((cb) => cb(c))),
    line: (id: string, text: string) => send('line', { line_id: id, text_delta: text, final: false, cancelled: false, error: null, lane: 'character', reason: null }),
    accepted: (id: string) => send('turn_accepted', { line_id: id, conversation_id: null, source: 'text', trace_id: `tr-${id}`, side: false }),
  };
}

const regions = () => document.querySelectorAll('[data-surface-root="bubble"] [data-region]').length;

describe('the bubble opens only for something to read or answer', () => {
  it('draws no card while she only works', async () => {
    const b = mountBubble();
    await b.presence(presenceOf({ role: role('running_tool') }));
    expect(regions()).toBe(0);
  });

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

  it('keeps the last card, inert, for a moment after there is nothing left to say', async () => {
    vi.useFakeTimers();
    try {
      const b = mountBubble();
      await b.presence(presenceOf());
      await b.line('l1', '我看看');
      const card = document.querySelector('[data-bubble]');
      await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
      expect(document.querySelector('[data-bubble]')).toBe(card);
      expect(card?.closest('[inert]')).not.toBeNull();
      await b.line('l2', '再说一句');
      expect(document.querySelector('[data-bubble]')).toBe(card);
      expect(card?.closest('[inert]')).toBeNull();
      await flush(async () => fireEvent.click(screen.getByRole('button', { name: '关闭' })));
      await flush(async () => vi.advanceTimersByTime(600));
      expect(document.querySelector('[data-bubble]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows her line under a reminder put away', async () => {
    const b = mountBubble();
    await b.presence(presenceOf());
    await b.cards([{ id: 'rem-c1', kind: 'notice', variant: 'reminder', at: NOW, title: 'c1 组会', commitment_id: 'c1', collapsed: true }]);
    await b.line('l1', '我看看');
    screen.getByText('我看看');
  });

  it('lays glass under her one-line card, none under the talk float her line after her thought turns it into', async () => {
    const b = mountBubble();
    await b.presence(presenceOf({ thought: THOUGHT }));
    expect([...document.querySelectorAll('[data-glass]')]).toEqual([document.querySelector('[data-bubble]')]);
    await b.line('l1', '我看看');
    screen.getByText('我看看');
    expect(document.querySelector('[data-talk]')).not.toBeNull();
    expect(document.querySelectorAll('[data-glass]:not([inert] *)')).toHaveLength(0);
  });
});

const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1, backoff: null }, avatar: { state: 'running', pid: 2, backoff: null }, voice: 'on' }, computerUseActive: false, plugins: ['light_ai'], ...extra,
});
const ANCHOR: DesktopAnchor = { panel: 'hud', state: 'settled', side: 'right', docked: null, far: false, toHead: { dx: -40, dy: 0 }, room: { width: 400, height: 400 } };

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
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => ((cards = cb), () => {}));
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  render(<ChipRoot />);
  return {
    action,
    openMain,
    cards: (list: StackPayload['cards']) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
    pointer: (p: PointerState) => flush(async () => onPointer?.(p)),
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
  it('stacks her face over the marks, each a region; the 正在做 line is the spinner\'s tip and her busy face\'s', async () => {
    const c = mountChip();
    await c.push(presenceOf({ role: role('running_tool', { doing: '在跑 swift test' }) }));
    expect(items()).toEqual(['mood', 'working']);
    expect(document.querySelectorAll('[data-region]')).toHaveLength(2);
    expect(item('mood')?.querySelector('[data-mood]')?.getAttribute('data-mood')).toBe('busy');
    expect(tip('working')).toBe('在跑 swift test');
    expect(tip('mood')).toBe('在处理任务：在跑 swift test');
    expect(item('working')?.querySelector('button')?.getAttribute('aria-label')).toBe('执行中');
  });

  it('shows her calm face alone while she idles', async () => {
    const c = mountChip();
    await c.push(presenceOf());
    expect(items()).toEqual(['mood']);
    expect(tip('mood')).toBe('平静');
    await c.push(presenceOf({ role: role('idle', { body: { activity: 'sleep', mood: 'normal' } }) }));
    expect(screen.getByRole('img', { name: '睡着了' })).not.toBeNull();
  });

  it('orders the marks, counts them in their names, and opens what each stands for', async () => {
    const c = mountChip();
    const raw = presenceOf({ role: role('thinking'), pending: { approvals: [{ id: 'a1' }, { id: 'a2' }], reminders: [{ id: 'r1' }] } });
    await c.push(raw, { unread: { count: 3, text: '构建又红了！我看了下日志，是同一个超时。' } });
    expect(items()).toEqual(['mood', 'waiting', 'reminder', 'unread', 'working']);
    expect(item('waiting')?.textContent).toBe('待批准 2');
    expect(screen.getByRole('button', { name: '待批准 2 项' })).not.toBeNull();
    expect(screen.getByRole('button', { name: '提醒 1 条' }).textContent).toBe('1');
    expect(screen.getByRole('button', { name: '未读 3 条' }).querySelector('svg')?.getAttribute('data-shape')).toBe('unread');
    expect(tip('unread')).toBe('构建又红了！');
    press('waiting');
    expect(c.action).toHaveBeenLastCalledWith('openStack');
    press('reminder');
    expect(c.action).toHaveBeenLastCalledWith('openStack');
    press('unread');
    expect(c.action).toHaveBeenLastCalledWith('openUnread');
    press('working');
    expect(c.openMain).toHaveBeenLastCalledWith('/tasks');
  });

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

  it('her voice muted shows in the state row; a click opens the setting that turns it back on', async () => {
    const c = mountChip();
    await c.push(presenceOf({ voice: { state: 'idle', muted: false } }));
    expect(items()).toEqual(['mood']);
    await c.push(presenceOf({ voice: { state: 'idle', muted: true } }), { quietUntil: NOW + 60 * 60_000 });
    expect(items()).toEqual(['mood', 'quiet', 'muted']);
    expect(screen.getByRole('button', { name: '已静音' }).querySelector('svg')?.getAttribute('data-shape')).toBe('muted');
    expect(tip('muted')).toBe('已静音：点击前往「功能」开启「角色语音输出」');
    press('muted');
    expect(c.openMain).toHaveBeenLastCalledWith(navRoute({ page: 'settings', group: 'perm', item: 'mute' }));
  });

  it('marks no wait the bubble shows on an approval card', async () => {
    const c = mountChip();
    await c.push(presenceOf({ pending: { approvals: [{ id: 'a1' }] } }));
    expect(items()).toEqual(['mood', 'waiting']);
    await c.cards(stackScenario('session-approval').cards);
    expect(items()).toEqual(['mood']);
    expect(screen.getByRole('img', { name: '等待回应' })).not.toBeNull();
  });

  it('unplugged is the plug alone, which restarts agentd; on her left the capsule side turns outward', async () => {
    const c = mountChip();
    const restart = vi.spyOn(getBridge().supervisor, 'restart').mockResolvedValue();
    await c.push({ offline: true });
    expect(items()).toEqual(['offline']);
    const mark = () => item('offline')?.querySelector('[data-stub="StatusMark"]');
    expect(mark()?.querySelector('svg')?.getAttribute('data-shape')).toBe('plug');
    expect(mark()?.hasAttribute('data-mirror')).toBe(false);
    press('offline');
    expect(restart).toHaveBeenCalledWith('agentd');
    await c.push({ offline: true }, {}, { ...ANCHOR, toHead: { dx: 220, dy: -36 } });
    expect(mark()?.hasAttribute('data-mirror')).toBe(true);
    expect(document.querySelector('[data-surface-root="chip"]')?.getAttribute('data-tip')).toBe('left');
  });

  it('drops an error once it is opened, and her troubled face with it', async () => {
    const c = mountChip();
    await c.push(presenceOf({ sessions: [{ id: 's1', title: 'Codex', state: 'error', status: 'error' }] }));
    expect(items()).toEqual(['mood', 'error']);
    expect(item('error')?.textContent).toBe('出错');
    expect(screen.getByRole('img', { name: '烦恼' })).not.toBeNull();
    await flush(async () => press('error'));
    expect(c.action).toHaveBeenLastCalledWith('openStack');
    expect(items()).toEqual(['mood']);
    expect(screen.getByRole('img', { name: '平静' })).not.toBeNull();
  });

  it('a mark clicked away under the mouse leaves no hover behind: native\'s pointer shows the next tip', async () => {
    const c = mountChip();
    await c.push(presenceOf({ sessions: [{ id: 's1', title: 'Codex', state: 'error', status: 'error' }] }));
    fireEvent.mouseEnter(item('error')!);
    await flush(async () => press('error'));
    expect(items()).toEqual(['mood']);
    // jsdom lays nothing out: every mark is at (0, 0), so the pointer there is on the first, her face.
    await c.pointer({ x: 0, y: 0, inside: true });
    expect(screen.getByRole('tooltip').textContent).toBe('平静');
  });

  it('claims a ritual on a click, and has no mark for it until the next one', async () => {
    const c = mountChip();
    await c.push(presenceOf({ ritual: { kind: 'report', since: SAMPLED } }));
    expect(screen.getByRole('button', { name: '今日汇报' }).querySelector('svg')?.getAttribute('data-shape')).toBe('report');
    await flush(async () => press('ritual'));
    expect(c.action).toHaveBeenLastCalledWith('claimRitual');
    expect(item('ritual')).toBeNull();
    await c.push(presenceOf({ ritual: { kind: 'morning', since: SAMPLED + 60 } }));
    expect(screen.getByRole('button', { name: '早安' }).querySelector('svg')?.getAttribute('data-shape')).toBe('morning');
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

  it('shows focus with its minutes left and background runs with their count', async () => {
    const c = mountChip();
    await c.push(presenceOf({ role: role('idle', { background_runs: 2 }), focus: { until: SAMPLED + 18 * 60, minutes: 25 } }));
    expect(items()).toEqual(['mood', 'focus', 'background']);
    expect(screen.getByRole('img', { name: '专注 剩余 18 分钟' }).textContent).toBe('18');
    expect(screen.getByRole('img', { name: '后台任务 2 个' }).textContent).toBe('2');
  });

  it('hides while her hover buttons are open, or while she is docked', async () => {
    const c = mountChip();
    await c.push(presenceOf({ role: role('running_tool') }), { dock: { open: true, side: 'right', compact: false } });
    expect(items()).toEqual([]);
    await c.push(presenceOf({ role: role('running_tool') }), { dock: { open: false, side: 'right', compact: false } }, { ...ANCHOR, state: 'docked', docked: 'noroom' });
    expect(items()).toEqual([]);
    expect(document.querySelectorAll('[data-region]')).toHaveLength(0);
    await c.push(presenceOf({ role: role('running_tool') }));
    expect(items()).toEqual(['mood', 'working']);
  });
});

