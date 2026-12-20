// 动作's own tabs: the bar's 桌面预览 belongs to 动作表, and on 生成 to a picked motion of hers, played once on the desktop; a
// link to a motion row opens 动作表, and a face held on the preview is let go when the page goes.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator } from '../../src/pages/character/Operator';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

const noop = () => {};
const toast = vi.fn();

function install() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
  return { bridge, facial: vi.spyOn(bridge.avatar.preview, 'facial') };
}

function Op({ motionRow, motionView }: { motionRow?: string; motionView?: 'generate' | 'switches' }) {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <Operator
        roster={[{ id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] }]}
        current="si"
        sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
        offline={false}
        backoff={null}
        onRestart={noop}
        actions={MOTIONS}
        motionsError={null}
        onRetryMotions={noop}
        charState={STATE_WITH_CAUSES}
        toast={toast}
        {...(motionRow ? { motionRow } : {})}
        {...(motionView ? { motionView } : {})}
      />
    </QueryClientProvider>
  );
}

const tab = (name: string) => act(async () => void fireEvent.click(within(screen.getAllByRole('tablist', { name: '角色页签' })[0]!).getByRole('tab', { name: new RegExp(name) })));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  toast.mockReset();
  pluginsReset();
  localStorage.removeItem('ef.devMode');
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

describe('动作 tabs', () => {
  it('shows 桌面预览 on 动作表 only, not over 表情 or 生成', async () => {
    install();
    render(<Op />);
    expect(screen.getByRole('button', { name: /桌面预览/ })).toBeTruthy();
    await tab('表情');
    expect(screen.queryByRole('button', { name: /桌面预览/ })).toBeNull();
    await tab('生成');
    expect(screen.queryByRole('button', { name: /桌面预览/ })).toBeNull();
  });

  it('draws 生成 with a padlock while 动作生成 is off and still opens it; with 动作生成 on it keeps its own icon', async () => {
    install();
    render(<Op />);
    const gen = () => within(screen.getAllByRole('tablist', { name: '角色页签' })[0]!).getByRole('tab', { name: /生成/ });
    expect(gen().querySelector('[data-icon="lock"]')).toBeTruthy();
    expect(gen().getAttribute('aria-description')).toMatch(/^已关闭/);
    await tab('生成');
    expect(gen().getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[data-generate="plugin-off"]')).toBeTruthy();
    cleanup();
    pluginsOn('motion_generation');
    render(<Op />);
    expect(gen().querySelector('[data-icon="lock"]')).toBeNull();
    expect(gen().querySelector('[data-icon="bolt"]')).toBeTruthy();
    expect(gen().hasAttribute('aria-description')).toBe(false);
  });

  it('a link to a motion row opens 动作表 from another tab', async () => {
    install();
    // The table scrolls the linked row into view; jsdom has no scrolling.
    Element.prototype.scrollIntoView = noop;
    const { rerender } = render(<Op />);
    await tab('表情');
    rerender(<Op motionRow="nod" />);
    expect(screen.getByRole('grid', { name: '全部动作' })).toBeTruthy();
  });

  it('a link to 生成 (`?view=generate`) opens that tab, on opening and from another tab', async () => {
    install();
    const { rerender } = render(<Op motionView="generate" />);
    expect(screen.getByRole('region', { name: '生成试播' })).toBeTruthy();
    await tab('表情');
    rerender(<Op />);
    rerender(<Op motionView="generate" />);
    expect(screen.getByRole('region', { name: '生成试播' })).toBeTruthy();
  });

  it('a link to a switch (`?view=switches&row=`) opens 开关 with that row selected and when it plays on the foot line', async () => {
    install();
    Element.prototype.scrollIntoView = vi.fn();
    render(<Op motionView="switches" motionRow="whisper" />);
    const pane = screen.getByRole('region', { name: '动作开关' });
    expect(pane.querySelector('[data-motion-switch="whisper"]')?.hasAttribute('data-sel')).toBe(true);
    expect(pane.querySelector('[data-motion-switch="nod"]')?.hasAttribute('data-sel')).toBe(false);
    expect(pane.querySelector('[data-stub="SRowFoot"]')?.textContent).toBe('小声说会议模式下说话时压低声音、凑近一点。');
  });

  it('lets a held face go when the page goes', async () => {
    const { facial } = install();
    const { unmount } = render(<Op />);
    await tab('表情');
    const list = await screen.findByRole('list', { name: '表情' });
    await act(async () => void fireEvent.click(within(list).getAllByRole('button')[0]!));
    expect(facial).toHaveBeenLastCalledWith(expect.any(String));
    unmount();
    await waitFor(() => expect(facial).toHaveBeenLastCalledWith(null));
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const PLAY = '/motions/library/gm-00000000000000a6/play';

/** 生成 with the demo's motions of hers, each agentd call seen. */
function generate() {
  const { bridge } = install();
  pluginsOn('motion_generation');
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });
  const real = bridge.agentd.request.bind(bridge.agentd);
  const request = vi.spyOn(bridge.agentd, 'request');
  const action = vi.spyOn(bridge.avatar, 'playAction');
  const seen = (method: string, path: string) => request.mock.calls.filter((c) => c[0] === method && c[1] === path).length;
  return { real, request, action, seen };
}
const preview = () => screen.queryByRole('button', { name: /桌面预览/ });
/** 角色的动作 opens on 收藏; the demo's waving one is among 最近. */
const recent = async () => {
  const side = within(await screen.findByRole('radiogroup', { name: '收藏或最近' })).getByRole('radio', { name: /^最近/ });
  if (side.getAttribute('aria-checked') !== 'true') await act(async () => void fireEvent.click(side));
  return screen.findByRole('list', { name: '最近' });
};
const waves = async () => {
  await recent();
  await act(async () => void fireEvent.click(await screen.findByRole('button', { name: /A girl waves happily/ })));
};

describe('生成 on the bar', () => {
  it.each([true, false])('plays a picked motion of hers once on the desktop from 桌面预览 (开发者模式 %s)', async (dev) => {
    setDevMode(dev);
    const { action, seen } = generate();
    render(<Op />);
    await tab('生成');
    await recent();
    expect(preview()).toBeNull();
    await waves();
    const reads = seen('GET', '/motions/library');
    await act(async () => void fireEvent.click(preview()!));
    expect(seen('POST', PLAY)).toBe(1);
    expect(action).not.toHaveBeenCalled();
    await waitFor(() => expect(seen('GET', '/motions/library')).toBe(reads + 1));
    expect(toast).not.toHaveBeenCalled();
  });

  it('says why she would not do it', async () => {
    const { real, request } = generate();
    request.mockImplementation(async (method, path, ...rest) =>
      method === 'POST' && path === PLAY ? { status: 200, body: { accepted: false, reason: 'busy' } as never } : real(method, path, ...rest));
    render(<Op />);
    await tab('生成');
    await waves();
    await act(async () => void fireEvent.click(preview()!));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('播放动作失败：角色正忙，请稍后重试', { severity: 'danger' }));
  });

  it('offers 停止 on 生成 while a loop from 动作表 still runs, which agentd would put before her motion', async () => {
    setDevMode(true);
    generate();
    const stop = vi.spyOn(window.agenticComplex!.avatar, 'stopAction').mockResolvedValue();
    render(<Op />);
    await act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));
    await act(async () => void fireEvent.click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' })));
    await act(async () => void fireEvent.click(preview()!));
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
    await tab('生成');
    await waves();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('lets the pick go when the tab is left', async () => {
    generate();
    render(<Op />);
    await tab('生成');
    await waves();
    expect(preview()).toBeTruthy();
    await tab('表情');
    await tab('生成');
    await recent();
    expect(preview()).toBeNull();
  });
});
