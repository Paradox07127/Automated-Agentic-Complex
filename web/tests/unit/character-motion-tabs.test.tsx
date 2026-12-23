import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { navigate } from '../../src/shell/nav';
import { pageProps } from './operatorPage';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

const noop = () => {};
const toast = vi.fn();

function install() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
  return { bridge, facial: vi.spyOn(bridge.avatar.preview, 'facial') };
}

function Op({ motionRow, motionView, ask, pane }: { motionRow?: string; motionView?: 'generate' | 'switches'; ask?: OperatorProps['ask']; pane?: OperatorProps['pane'] }) {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <Operator
        {...pageProps}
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
        {...(ask ? { ask } : {})}
        {...(pane ? { pane } : {})}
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
});

/** The page with `?view=` read from the link, as Page.tsx passes it. */
function Linked() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const view = new URLSearchParams(hash.split('?')[1] ?? '').get('view');
  return <Op {...(view === 'generate' ? { motionView: view } : {})} />;
}
const lit = (name: string) => within(screen.getAllByRole('tablist', { name: '角色页签' })[0]!).getByRole('tab', { name: new RegExp(name) }).getAttribute('aria-selected') === 'true';

describe('动作 links and leaving', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('opens 生成 again when the same link lands after the user picked another tab', async () => {
    generate();
    const to = { page: 'character', pane: 'motion', view: 'generate' } as const;
    navigate(to);
    render(<Linked />);
    await waitFor(() => expect(lit('生成')).toBe(true));
    await tab('动作库');
    expect(lit('动作库')).toBe(true);
    navigate(to);
    await waitFor(() => expect(lit('生成')).toBe(true));
  });

  it('lights 动作库 on 导入动作, whose key stands beside that list, and a click on it goes back to the list', async () => {
    install();
    render(<Op pane="import" />);
    expect(lit('动作库')).toBe(true);
    await tab('动作库');
    expect(window.location.hash).toContain('pane=motion');
  });

  it('does not call a switch that saves as it flips unsaved when 动作编排 opens before it answers', async () => {
    setDevMode(false);
    const { bridge } = install();
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockReturnValue(new Promise(() => {}));
    const ask = vi.fn();
    render(<Op ask={ask} />);
    await tab('开关');
    await act(async () => void fireEvent.click(screen.getAllByRole('switch')[0]!));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '动作编排' })));
    expect(ask).not.toHaveBeenCalled();
    expect(window.location.hash).toContain('pane=chain');
  });
});
