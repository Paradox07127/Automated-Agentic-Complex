import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OperatorPage } from './operatorPage';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

const noop = () => {};

function install() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
  return { bridge, facial: vi.spyOn(bridge.avatar.preview, 'facial') };
}

const tab = (name: string) => act(async () => void fireEvent.click(within(screen.getAllByRole('tablist', { name: '角色页签' })[0]!).getByRole('tab', { name: new RegExp(name) })));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.removeItem('ef.devMode');
  delete window.agenticComplex;
});

describe('a section switch', () => {
  it('draws the new section at once, and a second switch stops the clips of the first', () => {
    install();
    // The panel's blocks; other parts play clips of their own.
    const running = new Set<object>();
    Element.prototype.animate = function () {
      const a = { play: noop, pause: noop, finish: noop, cancel: () => running.delete(a), finished: new Promise<Animation>(() => {}) } as unknown as Animation;
      if (this.parentElement?.matches('[data-switch="panel"]')) running.add(a);
      return a;
    };
    onTestFinished(() => void delete (Element.prototype as Partial<Element>).animate);
    const { rerender } = render(<OperatorPage pane="motion" />, { wrapper: WithQuery });
    expect(screen.getByRole('grid', { name: '全部动作' })).toBeTruthy();
    const before = new Set(running);
    rerender(<OperatorPage pane="look" />);
    expect(screen.queryByRole('grid', { name: '全部动作' })).toBeNull();
    expect(screen.getByRole('tab', { name: /服装/ })).toBeTruthy();
    const first = [...running].filter((a) => !before.has(a));
    expect(first.length).toBeGreaterThan(0);
    rerender(<OperatorPage pane="motion" />);
    expect(screen.getByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(first.filter((a) => running.has(a))).toEqual([]);
  });
});

describe('动作 tabs', () => {
  it('lets a held face go when the page goes', async () => {
    const { facial } = install();
    const { unmount } = render(<OperatorPage />, { wrapper: WithQuery });
    await tab('表情');
    const list = await screen.findByRole('list', { name: '表情' });
    await act(async () => void fireEvent.click(within(list).getAllByRole('button')[0]!));
    expect(facial).toHaveBeenLastCalledWith(expect.any(String));
    unmount();
    await waitFor(() => expect(facial).toHaveBeenLastCalledWith(null));
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', command: [], cwd: '' });

describe('生成 on the bar', () => {
  it('offers 停止 on 生成 while a loop from 动作表 still runs, which agentd would put before her motion', async () => {
    setDevMode(true);
    const { bridge } = install();
    pluginsOn('motion_generation');
    vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });
    const stop = vi.spyOn(bridge.avatar, 'stopAction').mockResolvedValue();
    render(<OperatorPage />, { wrapper: WithQuery });
    await act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
    await tab('生成');
    const side = within(await screen.findByRole('radiogroup', { name: '收藏或最近' })).getByRole('radio', { name: /^最近/ });
    if (side.getAttribute('aria-checked') !== 'true') await act(async () => void fireEvent.click(side));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: /A girl waves happily/ })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
