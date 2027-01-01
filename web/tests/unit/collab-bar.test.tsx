import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BarDoing, BarView } from '../../../protocol/ui-bridge/collaboration.mts';
import { CollabBar } from '../../src/surfaces/desktop/CollabBar';

const ACTING: BarView = {
  text: '', rev: 0, status: '✓ 城市', tone: '', dot: '协作中·当前窗口', receiving: true, sending: false, take: null, mic: 'none',
  heard: false, stops: true, escapes: true, card: null, ended: null, step: null, need: null, focus: 0,
};

test('sent words fold the bar again when agentd takes them before the page draws them being sent', () => {
  let show!: (view: BarView) => void;
  window.collaboration = { onView: (fn) => { show = fn; return () => {}; }, act: () => {} };
  render(<CollabBar />);
  act(() => show(ACTING));
  fireEvent.click(document.querySelector('#status')!);
  // The pointer stays on the bar, so the timer that folds an empty field does not run.
  fireEvent.pointerEnter(screen.getByRole('textbox').closest('section')!);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '做到哪了' } });
  act(() => {
    show({ ...ACTING, text: '做到哪了', sending: true });
    show({ ...ACTING, rev: 1 });
  });
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('a click decides the card that was on screen, and a press begun on one card never the next', () => {
  let show!: (view: BarView) => void;
  const did = vi.fn(), left = vi.fn();
  window.collaboration = { onView: (fn) => { show = fn; return left; }, act: did };
  const { unmount } = render(<CollabBar />);
  const card = (token: string) => act(() => show({ ...ACTING, card: { token, text: token } }));
  card('a');
  const button = () => document.querySelector('#approve')!, approve = button();
  card('b');
  fireEvent.click(approve);
  fireEvent.click(button());
  expect(did.mock.calls.filter(([a]) => a === 'confirm')).toEqual([['confirm', { token: 'b' }]]);
  unmount();
  expect(left).toHaveBeenCalledOnce();
});

afterEach(cleanup);

describe('what she is at', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  type Step = NonNullable<BarDoing['step']>;
  const open = () => {
    let draw!: (view: BarView) => void;
    const did = vi.fn();
    window.collaboration = { onView: (fn) => { draw = fn; return () => {}; }, act: did };
    render(<CollabBar />);
    return { did, show: (view: Partial<BarView>) => act(() => draw({ ...ACTING, ...view })) };
  };
  const at = (stage: Step['stage'], more: Partial<Step> = {}): Step => ({ stage, since: Date.now(), ...more });
  const line = () => document.querySelector('#status')?.textContent;
  // In pieces: an effect sets the next timer only once its own piece is over.
  const pass = (ms: number) => {
    for (let gone = 0; gone < ms; gone += 100) act(() => vi.advanceTimersByTime(Math.min(100, ms - gone)));
  };

  test.each<[Step['stage'], Partial<Step>, string, string]>([
    ['think', {}, '在想', '等回复 · 12 秒'],
    ['act', { op: 'click', name: '发送' }, '正在点「发送」', '等电脑回应 · 12 秒'],
    ['act', { op: 'click' }, '正在点击', '等电脑回应 · 12 秒'],
    ['act', { op: 'key', name: 'Cmd+S' }, '正在按 Cmd+S', '等电脑回应 · 12 秒'],
    ['act', { op: 'open', name: '计算器' }, '正在打开「计算器」', '等电脑回应 · 12 秒'],
    ['act', { op: 'type' }, '正在输入', '等电脑回应 · 12 秒'],
    ['view', {}, '等画面', '等画面 · 12 秒'],
    ['look', {}, '在看结果', '等回复 · 12 秒'],
    ['search', {}, '在查资料', '搜索中 · 12 秒'],
    ['user', {}, '等你操作', '等你操作'],
    ['reconnect', {}, '正在重连', '重连中 · 12 秒'],
  ])('%s %o reads %s, and %s when it lasts', (stage, more, now, later) => {
    open().show({ step: at(stage, more) });
    expect(line()).toBe(now);
    pass(4900);
    expect(line()).toBe(now);
    pass(7200);
    expect(line()).toBe(later);
    pass(1000);
    expect(line()).toBe(later.replace('12', '13'));
  });

  test('a new stage counts from its own start', () => {
    const { show } = open();
    show({ step: at('think') });
    pass(8000);
    expect(line()).toBe('等回复 · 8 秒');
    show({ step: at('look') });
    expect(line()).toBe('在看结果');
  });

  test('her words stand above the step, and the countdown, the Esc hint and a refusal keep the line', () => {
    const { show } = open();
    show({ status: '正文写成三段。\n✓ 点了「主题」', step: at('act', { op: 'type' }) });
    expect(document.querySelector('#reply')?.textContent).toBe('正文写成三段。');
    expect(line()).toBe('正在输入');
    for (const [stage, status] of [['count', '5 秒后发送，动一下鼠标就取消'], ['think', '再按 Esc 停下'], ['act', '未能提交，请重试']] as const) {
      show({ status, step: at(stage) });
      pass(6000);
      expect(line()).toBe(status);
    }
    // The shell holds the next stage back for a moment once the countdown is over.
    show({ status: '✓ 点了「主题」', step: at('count') });
    expect(line()).toBe('在想');
    show({ status: '✓ 点了「主题」', step: null });
    expect(line()).toBe('✓ 点了「主题」');
  });

  test('a screen reader hears of a new stage at most once in two seconds, and of no second that passes', async () => {
    const { show } = open();
    show({ step: at('think') });
    pass(1);
    const told: [number, string][] = [], start = Date.now(), region = screen.getByRole('status');
    expect(region.textContent).toBe('在想');
    const watch = new MutationObserver(() => told.push([Date.now() - start, region.textContent]));
    watch.observe(region, { childList: true, characterData: true, subtree: true });
    for (const [stage, op] of [['act', 'type'], ['view'], ['look'], ['act', 'scroll'], ['view'], ['look']] as const) {
      show({ step: at(stage, { op }) });
      for (let i = 0; i < 5; i++) {
        pass(100);
        await Promise.resolve();
      }
    }
    for (let i = 0; i < 90; i++) {
      pass(100);
      await Promise.resolve();
    }
    watch.disconnect();
    expect(told.map(([, words]) => words)).toEqual(['正在滚动', '在看结果']);
    expect(told[0]![0]).toBeGreaterThanOrEqual(2000);
    expect(told[1]![0] - told[0]![0]).toBeGreaterThanOrEqual(2000);
  });

  test('a screen reader hears of the countdown and the Esc hint at once', () => {
    const { show } = open();
    show({ step: at('think') });
    pass(300);
    const region = screen.getByRole('status');
    for (const [stage, status] of [['count', '5 秒后发送，动一下鼠标就取消'], ['act', '再按 Esc 停下']] as const) {
      show({ status, step: at(stage) });
      pass(100);
      expect(region.textContent).toBe(status);
    }
  });

  test.each(['accessibility', 'input_monitoring', 'computer_use'] as const)('what she lacks (%s) is a button beside the sentence', (need) => {
    const { did, show } = open();
    const stopped = { stops: false, escapes: false, need };
    show({ ...stopped, status: '我先停下了', tone: 'reply' });
    fireEvent.click(screen.getByRole('button', { name: '去设置' }));
    expect(did).toHaveBeenCalledWith('settings');
    // The shell keeps `need` until agentd takes the next request.
    show({ ...stopped, status: '请检查麦克风权限' });
    expect(screen.queryByRole('button', { name: '去设置' })).toBeNull();
  });

  test('there is no button for what no settings page solves', () => {
    const { show } = open();
    for (const need of ['busy', 'picture', null] as const) {
      show({ status: '我先停下了', tone: 'reply', stops: false, escapes: false, need });
      expect(screen.queryByRole('button', { name: '去设置' })).toBeNull();
    }
    const windows = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    show({ status: '我先停下了', tone: 'reply', stops: false, escapes: false, need: 'input_monitoring' });
    expect(screen.queryByRole('button', { name: '去设置' })).toBeNull();
    show({ status: '我先停下了', tone: 'reply', stops: false, escapes: false, need: 'computer_use' });
    expect(screen.queryByRole('button', { name: '去设置' })).not.toBeNull();
    windows.mockRestore();
  });
});
