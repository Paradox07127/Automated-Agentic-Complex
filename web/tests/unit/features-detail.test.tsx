import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { FACTS_KEY } from '../../src/data/memory';
import i18n from '../../src/i18n';
import { FeaturesPage } from '../../src/pages/features/Page';
import { bandTip, sendsOf } from '../../src/pages/settings/Band';
import { getPlugins, pluginKey } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';

async function mount(search: string, client = createQueryClient()) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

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
  it('asks before turning Screen Awareness off, says its records stay, and leads to clearing them first', async () => {
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    const turnOff = async () => {
      await act(async () => void fireEvent.click(await within(panel).findByRole('switch', { name: '屏幕感知' })));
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
});

it.each([
  ['mac', '/Users/me/App Support/logs', { command: '/Users/me/App Support/bin/agentic-complex', args: ['mcp'] }],
  ['windows', 'C:\\Users\\me\\app\\logs', { command: 'cmd', args: ['/c', 'C:\\Users\\me\\app\\bin\\agentic-complex.cmd', 'mcp'] }],
] as const)('gives other tools a config that starts her MCP server as it is on %s', async (platform, support, server) => {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const logs = { ...fake.logs, sources: async () => ({ ...(await fake.logs.sources()), dirs: { support, web: support } }) };
  window.agenticComplex = { ...fake, platform, logs };
  pluginsOn('light_ai', 'external_access');
  await mount('&item=plugins.external_access');
  await waitFor(() => expect(document.getElementById('set-external-json')).not.toBeNull());
  const text = (kind: string) => document.querySelector(`#set-external-${kind} code`)!.textContent!;
  expect(JSON.parse(text('json'))).toEqual({ mcpServers: { 'agentic-complex': server } });
  // A TOML basic string and a JSON one escape alike.
  expect(text('codex')).toBe(`[mcp_servers.agentic-complex]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}`);
});

it('says what else stops before a feature is turned off', async () => {
  pluginsOn('light_ai', 'personal_agent');
  await mount('&item=plugins.light_ai');
  const panel = await screen.findByRole('complementary');
  await within(panel).findByText(/^关闭后，.*派发任务与定时任务.*也将同步停用。$/);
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
    const client = createQueryClient();
    client.setQueryData(FACTS_KEY, { facts: [{ text: 'old' }] });
    await mount('&item=plugins.screen_awareness', client);
    const panel = within(await screen.findByRole('complementary'));
    fireEvent.click(await panel.findByRole('radio', { name: '设置' }));
    const row = await panel.findByRole('group', { name: '清除最近观察记录' });
    fireEvent.click(within(row).getByRole('button', { name: '15 分钟' }));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '删除' })));
    await waitFor(() => expect(sent).toHaveBeenCalledWith('DELETE', '/observation?range=15m', undefined, undefined));
    // The rows have already gone when the final disk cleanup reports an error.
    expect(client.getQueryData(FACTS_KEY)).toBeUndefined();
    return client;
  };

  it('clears the recent observations from its details without turning it on', async () => {
    const client = await clearOff(false);
    expect(await screen.findByText(/^已删除最近 15 分钟/)).toBeTruthy();
    const trace = ['trace-turn-text', 'old'];
    client.setQueryData(trace, { events: [{ text: 'old' }] });
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await act(async () => void fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '清空' })));
    expect(client.getQueryData(trace)).toBeUndefined();
    expect(getPlugins().screen_awareness).toBe(false);
  });

  it('reads and writes the exclusion list, which holds for the other features that read the screen', async () => {
    const sent = vi.spyOn(window.agenticComplex!.agentd, 'request');
    setPlugins({ [pluginKey('screen_awareness')]: false });
    await pluginsSaved();
    await mount('&item=exclude');
    const list = within(await screen.findByRole('region', { name: '排除的应用与网站' }));
    await list.findByText(/网站 │ icbc\.com\.cn/);
    fireEvent.change(list.getByLabelText('要排除的内容'), { target: { value: '钉钉' } });
    await act(async () => void fireEvent.click(list.getByRole('button', { name: '添加' })));
    expect(sent).toHaveBeenCalledWith('POST', '/blacklist', { field: 'app_names', value: '钉钉', delete_existing: false }, undefined);
  });

  it('says a clear that did not finish failed, why, and what to do', async () => {
    await clearOff(true);
    expect(await screen.findByText(i18n.t('settingsGroups:data.deleteFailed', { error: i18n.t('settingsGroups:data.incomplete') }))).toBeTruthy();
  });
});

describe('what a feature sends out', () => {
  it('says of each switch that restarts the backend that it does, and of no other', () => {
    for (const p of PLUGINS) expect(bandTip(p.id).includes('重启'), p.id).toBe(p.restart === 'backend');
  });

  it('counts the front window Read My Screen hands the model, whatever Screen Awareness\'s own window-text switch says', () => {
    const off = (k: string) => (['wintext', 'shot', 'typing', 'bgshot'].includes(k) ? false : undefined);
    expect(sendsOf('screen_reading', off)).toEqual([i18n.t('settings:outbound.wintext')]);
    // The activity summary goes with every turn while Screen Awareness is on; no finer switch holds it back.
    expect(sendsOf('screen_awareness', off)).toEqual([i18n.t('settings:feature.outbound.activity')]);
    expect(sendsOf('screen_awareness', () => null)).toEqual([i18n.t('settings:feature.outbound.activity')]);
    expect(sendsOf('screen_awareness', (k) => (k === 'wintext' ? true : off(k))))
      .toEqual([i18n.t('settings:feature.outbound.activity'), i18n.t('settings:feature.outbound.actions'), i18n.t('settings:outbound.wintext')]);
    // An outside program reads the last day's timeline only while it is kept.
    expect(sendsOf('external_access', off)).toEqual(['对话内容', '记忆']);
    pluginsOn('external_access');
    expect(sendsOf('external_access', () => true)).toEqual(['对话内容', '记忆']);
    pluginsOn('external_access', 'screen_awareness');
    expect(sendsOf('external_access', () => true)).toEqual(['对话内容', '记忆', i18n.t('settings:outbound.timeline')]);
  });
});

describe('功能 canvas', () => {
  it('does not promise a service token when the built-in service needs none', async () => {
    setPlugins({ 'plugins.motion_generation': false });
    await mount('&item=plugins.motion_generation');
    const panel = within(await screen.findByRole('complementary'));
    fireEvent.click(await panel.findByRole('radio', { name: '设置' }));
    expect(await panel.findByRole('group', { name: '去噪步数' })).toBeTruthy();
    expect(panel.queryByRole('group', { name: '动作生成服务令牌' })).toBeNull();
    cleanup();
    pluginsOn('motion_generation');
    await mount('&item=plugins.motion_generation');
    const on = within(await screen.findByRole('complementary'));
    expect(await on.findByRole('group', { name: '动作组件' })).toBeTruthy();
    expect(on.getByRole('group', { name: '去噪步数' })).toBeTruthy();
  });

  it('lets 附带截图 be set from 电脑操作 while 屏幕识读 is off', async () => {
    pluginsOn('light_ai', 'computer_use');
    await mount('&item=plugins.computer_use');
    const panel = await screen.findByRole('complementary');
    const toggle = await within(panel).findByRole('switch', { name: '附带截图' });
    expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
    expect((await window.agenticComplex!.settings.read()).saved.shot).toBe(true);
    await act(async () => void fireEvent.click(toggle));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '关闭并删除' })));
    expect((await window.agenticComplex!.settings.read()).saved.shot).toBe(false);
  });

  it('keeps a moved block where it was put after the page is left, until 整理', async () => {
    const at = () => document.querySelector<HTMLElement>('[data-node="voice"]')!.style.cssText;
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    const home = at();
    fireEvent.keyDown(document.querySelector('[data-node="voice"]')!, { key: 'ArrowRight' });
    const moved = at();
    expect(moved).not.toBe(home);
    cleanup();
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    expect(at()).toBe(moved);
    fireEvent.click(screen.getByRole('button', { name: '整理' }));
    expect(at()).toBe(home);
    cleanup();
    await mount('&item=plugins.voice');
    await screen.findByRole('complementary');
    expect(at()).toBe(home);
  });

  it('says which macOS voice input needs on the rows for it where the system cannot take it, and leaves her own voice', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, capabilities: { voiceInput: false } });
    pluginsOn('voice');
    await mount('&item=plugins.voice');
    const panel = await screen.findByRole('complementary');
    await within(panel).findAllByText('语音输入需要 macOS 26 或更新');
    const told = Array.from(panel.querySelectorAll('[data-row]')).filter((r) => r.textContent?.includes('macOS 26')).map((r) => r.getAttribute('data-row'));
    expect(told).toEqual(['micDevice', 'hk_ptt', 'hk_talk']);
  });

  it('turns to 设置 for a link to a row, keeps the tab picked, and gives the focus back to the node on closing', async () => {
    pluginsOn('light_ai');
    await mount('&item=mute');
    const tab = (name: string) => within(screen.getByRole('complementary')).getByRole('radio', { name });
    await screen.findByRole('complementary');
    expect(tab('设置').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(tab('介绍'));
    expect(tab('介绍').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '展开' }));
    expect(within(screen.getByRole('complementary')).queryByRole('radio', { name: '介绍' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('complementary'), { key: 'Escape' });
    expect(tab('介绍').getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(screen.getByRole('complementary'), { key: 'Escape' });
    expect(screen.queryByRole('complementary')).toBeNull();
    expect((document.activeElement as HTMLElement).dataset.node).toBe('voice');
  });

  it('turns a locked feature on together with its prerequisite', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), false])));
    await mount('&item=plugins.external_access');
    const panel = await screen.findByRole('complementary');
    await act(async () => void fireEvent.click(within(panel).getByRole('button', { name: /^连同.*AI 对话.*一起开启/ })));
    const saved = (await window.agenticComplex!.settings.read()).saved;
    expect([saved[pluginKey('light_ai')], saved[pluginKey('external_access')]]).toEqual([true, true]);
  });
});

// Who pays for a model-billed plug-in: the user's own account and quota on an existing sign-in, usage under an API key.
it.each([['native', '用你自己的账号和额度', '按模型用量计费'], ['api_key', '按模型用量计费', '用你自己的账号和额度']])('signed in with %s it says %s', async (auth, says, not) => {
  pluginsOn();
  const fake = createFakeBridge({ surface: 'main', still: true });
  const request = (async (method, path, body) => {
    const r = await fake.agentd.request(method, path, body);
    return auth === 'api_key' && path.startsWith('/character/runtime') ? { ...r, body: { ...(r.body as object), auth_source: auth } } : r;
  }) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request } };
  for (const id of ['light_ai', 'screen_reading']) {
    await mount(`&item=plugins.${id}`);
    await waitFor(() => expect(screen.getByRole('complementary').textContent).toContain(says));
    expect(screen.getByRole('complementary').textContent).not.toContain(not);
    cleanup();
  }
  await mount('&item=plugins.computer_use');
  expect((await screen.findByRole('complementary')).textContent).not.toContain(says);
});
