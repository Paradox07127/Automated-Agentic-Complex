import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { mountPage } from './mountPage';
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
  setDevMode(true);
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
    expect(screen.getByRole('group', { name: '外观' })).toBeTruthy();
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
    facial.mockResolvedValue(true);
    const { unmount } = render(<OperatorPage />, { wrapper: WithQuery });
    await tab('表情');
    const list = await screen.findByRole('list', { name: '表情' });
    await act(async () => void fireEvent.click(within(list).getAllByRole('button')[0]!));
    expect(facial).toHaveBeenLastCalledWith(expect.any(String));
    unmount();
    await waitFor(() => expect(facial).toHaveBeenLastCalledWith(null));
  });

  it('reverts the held expression and notifies the user when the preview is not ready', async () => {
    install();
    const toast = vi.fn();
    render(<OperatorPage toast={toast} />, { wrapper: WithQuery });
    await tab('表情');
    const list = await screen.findByRole('list', { name: '表情' });
    const row = within(list).getAllByRole('button')[0]!;
    await act(async () => void fireEvent.click(row));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), { severity: 'warning' }));
    expect(row.getAttribute('aria-pressed')).not.toBe('true');
    expect(screen.queryByRole('button', { name: '停止表情' })).toBeNull();
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', command: [], cwd: '' });

describe('生成 on the rail', () => {
  it('is a section of its own beside 动作, locked while 动作生成 is off, and opens either way', async () => {
    install();
    const { router } = mountPage(CharacterPage, '/?still=1&pane=motion');
    setNavRouter(router);
    const cell = () => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name: '生成' });
    await waitFor(() => expect(cell().getAttribute('aria-description')).toContain('动作生成'));
    expect(screen.queryByRole('tab', { name: /生成/ })).toBeNull();
    await act(async () => void fireEvent.click(cell()));
    await waitFor(() => expect(cell().getAttribute('aria-current')).toBe('page'));
    expect(await screen.findByRole('region', { name: /的动作$/ })).toBeTruthy();
    act(() => pluginsOn('motion_generation'));
    expect(cell().getAttribute('aria-description')).toBeNull();
  });
});

describe('视频动捕 on the rail', () => {
  it('is a section of its own, locked while its plug-in is off, and opens either way', async () => {
    install();
    const { router } = mountPage(CharacterPage, '/?still=1&pane=mmd');
    setNavRouter(router);
    const cell = () => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name: '动捕' });
    await waitFor(() => expect(cell().getAttribute('aria-description')).toContain('视频动捕'));
    expect(within(screen.getByRole('navigation', { name: '角色分区' })).getAllByRole('button').slice(-2).map((b) => b.textContent)).toEqual(['舞蹈', '动捕']);
    expect(screen.queryByRole('tab', { name: /视频动捕/ })).toBeNull();
    await act(async () => void fireEvent.click(cell()));
    await waitFor(() => expect(cell().getAttribute('aria-current')).toBe('page'));
    expect(await screen.findByRole('button', { name: /前往开启/ })).toBeTruthy();
    act(() => pluginsOn('motion_capture'));
    expect(cell().getAttribute('aria-description')).toBeNull();
  });
});

describe('a clip kept on 动捕', () => {
  it('leads to its row on 生成, picked, and is still on 动捕 on the way back', async () => {
    const { bridge } = install();
    pluginsOn('motion_capture');
    vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('off'), mocap: record('url'), llm: record('off') });
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h', displayName: 'dance.mp4' });
    const id = 'gm-00000000000000a5';
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({ ok: true, id, seconds: 6 });
    const { router, container } = mountPage(CharacterPage, '/?still=1&pane=mocap');
    setNavRouter(router);
    const click = async (role: 'button' | 'radio', name: RegExp | string) => {
      const el = await screen.findByRole(role, { name });
      await act(async () => void fireEvent.click(el));
    };
    await click('radio', '本地视频');
    await click('button', '选择视频');
    await click('button', /开始提取/);
    await click('button', '收藏');
    await click('button', /前往生成/);
    await waitFor(() => expect(container.querySelector(`[data-her-motion="${id}"] [aria-pressed="true"]`)).not.toBeNull());
    await act(async () => void fireEvent.click(within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name: '动捕' })));
    expect(await screen.findByRole('button', { name: '取消收藏' })).toBeTruthy();
    expect(screen.getByText('dance.mp4')).toBeTruthy();
  });
});

describe('生成 on the bar', () => {
  it('offers 停止 on 生成 while a loop from 动作表 still runs, which agentd would put before her motion', async () => {
    setDevMode(true);
    const { bridge } = install();
    pluginsOn('motion_generation');
    vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });
    const stop = vi.spyOn(bridge.avatar, 'stopAction').mockResolvedValue();
    const { rerender } = render(<OperatorPage />, { wrapper: WithQuery });
    await act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
    rerender(<OperatorPage pane="generate" />);
    const side = within(await screen.findByRole('radiogroup', { name: '收藏、最近或导入' })).getByRole('radio', { name: /^最近/ });
    if (side.getAttribute('aria-checked') !== 'true') await act(async () => void fireEvent.click(side));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: /A girl waves happily/ })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
