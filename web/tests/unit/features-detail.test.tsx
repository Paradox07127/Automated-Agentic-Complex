import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { OPEN_HELP } from '../../src/features/help/open';
import i18n from '../../src/i18n';
import { FeaturesPage } from '../../src/pages/features/Page';
import { ViewSeg } from '../../src/pages/features/ViewSeg';
import { sendsOf } from '../../src/pages/settings/Band';
import { SettingsPage } from '../../src/pages/settings/Page';
import { getPlugins, pluginKey, setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string, page = FeaturesPage, saved: Record<string, unknown> = {}) {
  await pluginsSaved();
  if (Object.keys(saved).length) await window.agenticComplex!.settings.save(saved as never);
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const node = (id: string) => document.querySelector<HTMLElement>(`[data-node="${id}"]`);
const side = () => screen.getByRole('complementary');
const savedVals = async () => (await window.agenticComplex!.settings.read()).saved;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('a plug-in\'s details', () => {
  it('enables the missing kernel bridge and warns before turning off both switches', async () => {
    pluginsOn('light_ai', 'personal_agent');
    await mount('&item=plugins.light_ai', FeaturesPage, { kernel: 'codex' });
    const panel = await screen.findByRole('complementary');
    const switches = async () => {
      const saved = await savedVals();
      return [saved[pluginKey('light_ai')], saved[pluginKey('harness_bridge')]];
    };
    const enable = await within(panel).findByRole('button', { name: '开启' });
    await act(async () => void fireEvent.click(enable));
    await waitFor(async () => expect(await switches()).toEqual([true, true]));
    const warning = i18n.t('featureBoard.stops', { ns: 'settings', names: [i18n.t('plugins:harness_bridge'), i18n.t('plugins:personal_agent'), '截图翻译'].join(i18n.t('settings:listSep')) });
    await waitFor(() => expect(panel.textContent).toContain(warning));
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: '关闭' })));
    await waitFor(async () => expect(await switches()).toEqual([false, false]));
  });

  it('ends 关闭 with the cancel circle of the other dark keys, for a built-in and a user plug-in', async () => {
    pluginsOn('light_ai', 'screen_reading');
    await mount('&item=plugins.screen_reading');
    const off = async () => within(await screen.findByRole('complementary')).findByRole('button', { name: '关闭' });
    expect((await off()).dataset.tail).toBe('close');
    await waitFor(() => expect(node('alice.screenshot-translate')).not.toBeNull());
    await act(async () => void fireEvent.click(node('alice.screenshot-translate')!));
    await waitFor(() => expect(side().textContent).toContain('本地文件'));
    expect((await off()).dataset.tail).toBe('close');
  });

  it('shows a missing permission and links to its settings row', async () => {
    window.location.hash = '#/?perms=denied:screenRecording';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    await waitFor(() => within(side()).getByRole('heading', { name: /缺 \d+ 项权限/ }));
    expect(side().textContent).toContain(i18n.t('settings:featureBoard.awarenessPermWhy', { perms: '屏幕录制' }));
    fireEvent.click(within(side()).getByRole('button', { name: /屏幕录制.*未授权/ }));
    expect(window.location.hash).toMatch(/^#\/settings\?.*item=screenRecording/);
  });

  it('says Screen Awareness without Accessibility runs in part and still sends the apps and times it records', async () => {
    window.location.hash = '#/?perms=denied:accessibility';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    await waitFor(() => within(side()).getByRole('heading', { name: /缺 \d+ 项权限/ }));
    expect(side().textContent).toContain('部分运行');
    expect(side().textContent).not.toContain('没在运行');
  });

  it('does not call Voice ready to use while its service is not connected', async () => {
    window.location.hash = '#/?feature=service';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('voice');
    await mount('&item=plugins.voice', FeaturesPage, { voiceProvider: 'breeze_api' });
    const title = await within(await screen.findByRole('complementary')).findByRole('heading', { level: 3 });
    await waitFor(() => expect(title.textContent).toContain(i18n.t('settings:feature.state.missing_service')));
    expect(title.textContent).not.toContain('开箱即用');
  });

  it('opens Breeze\'s own manual page, not the GPT-SoVITS guide, from Voice\'s deployment guide while Breeze speaks', async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_HELP, opened);
    try {
      pluginsOn('voice');
      await mount('&item=plugins.voice', FeaturesPage, { voiceProvider: 'breeze_cpp' });
      fireEvent.click(await within(await screen.findByRole('complementary')).findByRole('button', { name: '部署指南' }));
      expect(opened.mock.calls[0]?.[0]).toMatchObject({ detail: { entryId: 'breeze-voice' } });
    } finally {
      window.removeEventListener(OPEN_HELP, opened);
    }
  });

  it('links what it sends out to 外部数据流向 under 设置 › 隐私与数据', async () => {
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    fireEvent.click(await waitFor(() => within(side()).getByRole('button', { name: /隐私与数据/ })));
    expect(window.location.hash).toMatch(/^#\/settings\?(?=.*group=privacy)(?=.*item=out)/);
  });

  it.each(['denied', 'notDetermined'])('says an optional permission %s is not granted and links to its settings row', async (state) => {
    window.location.hash = `#/?perms=${state}:inputMonitoring`;
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('voice');
    await mount('&item=plugins.voice');
    fireEvent.click(await waitFor(() => within(side()).getByRole('button', { name: '输入监控 · 可选 · 未授权' })));
    expect(window.location.hash).toMatch(/^#\/settings\?.*item=inputMonitoring/);
  });

  it('picks the voice interface from one dropdown; Breeze on 地址 brings its address, token and test rows', async () => {
    pluginsOn('voice');
    await mount('&item=svc_tts', FeaturesPage, { voiceProvider: 'gsv_remote' });
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: '语音合成接口' })));
    await act(async () => void fireEvent.click(screen.getByRole('option', { name: 'Breeze' })));
    await act(async () => void fireEvent.click(within(within(panel).getByRole('radiogroup', { name: 'Breeze 运行方式' })).getByRole('radio', { name: '地址' })));
    for (const row of ['地址', '令牌', '测试连接']) expect(within(panel).getByRole('group', { name: row })).toBeTruthy();
  });

  it('leads 前往连接服务 to the voice service\'s address and puts the cursor in it', async () => {
    window.location.hash = '#/?feature=service';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn('voice');
    await window.agenticComplex.services.save('tts', { mode: 'url', url: 'http://10.0.0.5:9888', ssh_host: '', start_script: '', command: [], cwd: '' });
    await mount('&item=plugins.voice', FeaturesPage, { voiceProvider: 'gsv_remote' });
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: i18n.t('settings:feature.action.service') })));
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByRole('textbox', { name: '口型同步接口 地址' })));
  });

  it('asks before turning Screen Awareness off, says its records stay, and leads to clearing them first', async () => {
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    const turnOff = async () => {
      await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: '关闭' })));
      return screen.findByRole('dialog');
    };
    const asked = await turnOff();
    expect(asked.textContent).toContain(i18n.t('settings:awarenessOff.note'));
    expect((await savedVals())[pluginKey('screen_awareness')]).toBe(true);
    await act(async () => void fireEvent.click(within(asked).getByRole('button', { name: i18n.t('settings:awarenessOff.clear') })));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.querySelector('[data-row="delrecent"]')?.getAttribute('data-sel')).toBe('true'));
    expect((await savedVals())[pluginKey('screen_awareness')]).toBe(true);
    await act(async () => void fireEvent.click(within(await turnOff()).getByRole('button', { name: i18n.t('settings:awarenessOff.confirm') })));
    await waitFor(async () => expect((await savedVals())[pluginKey('screen_awareness')]).toBe(false));
  });

  it('leaves a linked feature behind when 列表 is picked, so the list opens', async () => {
    const router = await mount('&item=plugins.voice', () => <ViewSeg view="canvas" />);
    await act(async () => void fireEvent.click(await screen.findByRole('radio', { name: '列表' })));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ view: 'list' }));
    expect(router.state.location.search).not.toHaveProperty('item');
  });

  it('picks the linked card again for a link to another of its rows after a manual pick', async () => {
    pluginsOn();
    const router = await mount('&item=tts');
    await waitFor(() => expect(node('voice')?.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(node('light_ai')!);
    await waitFor(() => expect(node('light_ai')!.getAttribute('aria-pressed')).toBe('true'));
    await act(async () => void (await router.navigate({ to: '/', search: { still: '1', item: 'svc_tts' } })));
    await waitFor(() => expect(node('voice')!.getAttribute('aria-pressed')).toBe('true'));
  });

  it('opens 外部内核接入 itself for a link to its switch, not 「AI 对话」', async () => {
    pluginsOn('light_ai', 'harness_bridge');
    await mount('&item=plugins.harness_bridge');
    await waitFor(() => expect(node('harness_bridge')?.getAttribute('aria-pressed')).toBe('true'));
    expect(node('light_ai')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('does not call Video Motion Capture ready out of the box: its service is a component to install or the user\'s own', async () => {
    pluginsOn('motion_capture');
    await mount('&item=plugins.motion_capture');
    const title = await within(await screen.findByRole('complementary')).findByRole('heading', { level: 3 });
    expect(title.textContent).not.toContain('开箱即用');
    expect(title.textContent).toContain('需自建服务');
  });

  it('opens Motion Generation\'s deployment steps in the app\'s manual from its deployment guide', async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_HELP, opened);
    try {
      pluginsOn();
      await mount('&item=plugins.motion_generation');
      fireEvent.click(await within(await screen.findByRole('complementary')).findByRole('button', { name: '部署指南' }));
      expect(opened.mock.calls[0]?.[0]).toMatchObject({ detail: { entryId: 'motion-generation' } });
    } finally {
      window.removeEventListener(OPEN_HELP, opened);
    }
  });

  it('keeps both privacy links distinguishable and opens the feature each controls', async () => {
    pluginsOn();
    await mount('&group=privacy', SettingsPage);
    for (const name of ['排除名单与允许名单', '屏幕感知的记录']) {
      const row = await screen.findByRole('group', { name });
      window.location.hash = '';
      fireEvent.click(within(row).getByRole('button', { name: /在「功能」里设置/ }));
      expect(window.location.hash).toMatch(/^#\/features\?.*item=plugins\.screen_awareness/);
    }
  });
});

describe('the board in English', () => {
  it('names the goal filters and the setup badge in English', async () => {
    pluginsOn('voice');
    await act(() => i18n.changeLanguage('en'));
    try {
      await mount('&item=plugins.voice');
      const panel = await screen.findByRole('complementary');
      const goals = screen.getByRole('button', { name: 'All' }).parentElement!;
      expect(goals.getAttribute('aria-label')).not.toMatch(/\p{Script=Han}/u);
      for (const b of within(goals).getAllByRole('button')) expect(b.textContent).not.toMatch(/\p{Script=Han}/u);
      expect(panel.textContent).not.toMatch(/开箱即用|需自建服务|需模型账号|部署指南/);
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });
});

describe('Screen Awareness\'s records while it is off', () => {
  const clearOff = async (incomplete: boolean) => {
    const real = window.agenticComplex!.agentd.request;
    const sent = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      method === 'DELETE' && incomplete ? Promise.resolve({ status: 500, body: { error: 'delete_incomplete' }, error: { code: 'delete_incomplete' } }) : real(method, path, body),
    );
    setPlugins({ [pluginKey('screen_awareness')]: false });
    await pluginsSaved();
    render(<ToastHost />);
    await mount('&item=plugins.screen_awareness');
    const row = await within(await screen.findByRole('complementary')).findByRole('group', { name: '清除最近观察记录' });
    fireEvent.click(within(row).getByRole('button', { name: '15 分钟' }));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '删除' })));
    await waitFor(() => expect(sent).toHaveBeenCalledWith('DELETE', '/observation?range=15m', undefined, undefined));
  };

  it('clears the recent observations from its details without turning it on', async () => {
    await clearOff(false);
    expect(await screen.findByText(/^已删除最近 15 分钟/)).toBeTruthy();
    expect(getPlugins().screen_awareness).toBe(false);
  });

  it('says a clear that did not finish failed, why, and what to do', async () => {
    await clearOff(true);
    expect(await screen.findByText(i18n.t('settingsGroups:data.deleteFailed', { error: i18n.t('settingsGroups:data.incomplete') }))).toBeTruthy();
  });
});

describe('Screen Awareness\'s pause in its details', () => {
  it('pauses observing for an hour beside 关闭, then says until when and resumes it', async () => {
    const end = Date.now() + 60 * 60_000;
    const real = window.agenticComplex!.agentd.request;
    const sent = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/observation/paused'
        ? Promise.resolve({ status: 200, body: { paused_until: (body as { minutes: number }).minutes ? new Date(end).toISOString() : null } })
        : real(method, path, body),
    );
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    within(panel).getByRole('button', { name: '关闭' });
    await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observePause') })));
    expect(sent).toHaveBeenCalledWith('PUT', '/observation/paused', { minutes: 60 }, undefined);
    const resume = await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observeResume', { time: formatClock(end) }) });
    await act(async () => void fireEvent.click(resume));
    expect(sent).toHaveBeenCalledWith('PUT', '/observation/paused', { minutes: 0 }, undefined);
    await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observePause') });
  });

  it('offers the pause again the moment the hour is up, before the shell says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const end = Date.now() + 60 * 60_000;
    const real = window.agenticComplex!.agentd.request;
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/observation/paused' ? Promise.resolve({ status: 200, body: { paused_until: new Date(end).toISOString() } }) : real(method, path, body),
    );
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observePause') })));
    await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observeResume', { time: formatClock(end) }) });
    act(() => void vi.advanceTimersByTime(60 * 60_000));
    expect(within(panel).getByRole('button', { name: i18n.t('settings:featureBoard.observePause') })).toBeTruthy();
  });
});

describe('External Agent Access\'s details', () => {
  it('shows the program path other agents run, with a copy key that says it copied', async () => {
    const copied = vi.spyOn(window.agenticComplex!.clipboard, 'writeText');
    pluginsOn('light_ai', 'external_access');
    await mount('&item=plugins.external_access');
    const panel = await screen.findByRole('complementary');
    const cli = '~/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex';
    const row = await within(panel).findByRole('group', { name: i18n.t('settings:featureBoard.cliPath') });
    // On screen, not only in the visually hidden box a foot line would read from.
    expect(within(row).getByText(cli).closest('[class*="_vh_"]')).toBeNull();
    await act(async () => void fireEvent.click(within(row).getByRole('button', { name: '复制' })));
    expect(copied).toHaveBeenCalledWith(cli);
    expect(within(row).getByRole('button', { name: '已复制' })).toBeTruthy();
  });
});

describe('what a feature sends out', () => {
  it('counts the front window Read My Screen hands the model, whatever Screen Awareness\'s own window-text switch says', () => {
    const off = (k: string) => (['wintext', 'shot', 'web', 'typing', 'actions', 'bgshot'].includes(k) ? false : k === 'grain' ? 'status' : undefined);
    expect(sendsOf('screen_reading', off)).toEqual([i18n.t('settings:outbound.wintext')]);
    // The activity summary goes with every turn while Screen Awareness is on; no finer switch holds it back.
    expect(sendsOf('screen_awareness', off)).toEqual([i18n.t('settings:feature.outbound.activity')]);
    expect(sendsOf('screen_awareness', (k) => (k === 'actions' ? true : off(k))))
      .toEqual([i18n.t('settings:feature.outbound.activity'), i18n.t('settings:feature.outbound.actions')]);
  });
});
