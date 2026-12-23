// What each settings row that deletes, sends or stores the user's data does, and what it asks first.
import { notifyManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireBlacklist, WireRuntimePublic } from '../../src/domain/wire';
import { DIAG_STATE } from '../../src/mock/diag';
import { demoNative } from '../../src/mock/settings';
import { FeatureBoard } from '../../src/pages/features/Board';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, useSettings } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { DataSections, ResetRow } from '../../src/pages/settings/groups/Data';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { MocapTokenRow, MotionTokenRow } from '../../src/pages/settings/groups/ServiceSecrets';
import { TtsSecretRows } from '../../src/pages/settings/groups/SpeakService';
import { AgentActSection } from '../../src/pages/settings/groups/WebAccess';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings, WireScope } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, InFeatures, SettingsHost, type SettingsHostProps } from './settingsHarness';

// Publishes a read as soon as it is answered, so an `act` sees it.
notifyManager.setScheduler(queueMicrotask);

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

type Loaded = {
  native: Native;
  runtime: WireRuntimePublic;
  models: WireModelSettings;
  blacklist: WireBlacklist;
  scopes: WireScope[];
};

async function load(): Promise<Loaded> {
  const get = async <T,>(p: string) => (await window.agenticComplex!.agentd.request<T>('GET', p)).body as T;
  return {
    native: await demoNative(),
    runtime: await get<WireRuntimePublic>('/character/runtime'),
    models: await get<WireModelSettings>('/model/settings'),
    blacklist: await get<WireBlacklist>('/blacklist'),
    scopes: (await get<{ scopes: WireScope[] }>('/agent/scopes')).scopes,
  };
}

const DIAG = diagView(DIAG_STATE);

function Harness({ d, children, ...over }: { d: Loaded } & Omit<SettingsHostProps, 'native' | 'runtime' | 'models' | 'blacklist' | 'scopes'>) {
  return (
    <SettingsHost native={d.native} runtime={runtimeView(d.runtime)} models={d.models} diag={DIAG} blacklist={d.blacklist} scopes={d.scopes} {...over}>
      {children}
    </SettingsHost>
  );
}

let d: Loaded;
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  d = await load();
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const sent = (method: string, path: string) => request.mock.calls.find((c) => c[0] === method && c[1] === path)?.[2];

it.each([
  [{ total: 214, counts: {} }, '将删除共 214 条已收集的'],
  [null, '条数未知'],
])('asks before a reading goes off, saying how much is deleted, then saves (count %j)', async (count, said) => {
  const { settings } = window.agenticComplex!;
  vi.spyOn(settings, 'previewDestructive').mockImplementation(async () => count ?? Promise.reject({ code: 'failed' }));
  const save = vi.spyOn(settings, 'save');
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(screen.getByRole('radio', { name: '仅应用状态' }));
  const dialog = screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' });
  expect(dialog.textContent).toContain(said);
  expect(save).not.toHaveBeenCalled();
  await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
  expect(save).toHaveBeenCalledWith({ wintext: false });
});

it('撤销 of a destructive switch turned on asks before it goes off again', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  const off = { ...d, native: { ...d.native, saved: { ...d.native.saved, wintext: false } } };
  render(<Harness d={off}><FeatureRows /></Harness>);
  await click(screen.getByRole('radio', { name: '焦点内容' }));
  expect(save).toHaveBeenCalledTimes(1);
  await click(screen.getByTestId('toast-action'));
  expect(screen.getByRole('dialog', { name: '关闭「读取窗口文本」并删除已收集的内容？' })).toBeTruthy();
  expect(save).toHaveBeenCalledTimes(1);
});

it('恢复默认 puts every setting back but the ones marked to stay, agentd\'s own too', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  const changed = { login: true, uiLang: 'ja', 'rnd.bloom': false, 'beh.stay': 'stay', n_done: 'silent', voiceProvider: 'openai_speech', update: false };
  request.mockImplementation((method, p) => Promise.resolve({ status: 200, body: p === '/settings/reset' ? { rows: method === 'GET' ? ['quiet_hours'] : [] } : {} } as never));
  render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, ...changed } } }}><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  const ask = screen.getByRole('dialog');
  expect(ask.textContent).toContain('免打扰时段');
  expect(sent('POST', '/settings/reset')).toBeUndefined();
  expect(request.mock.calls.some(([method]) => method === 'POST')).toBe(false);
  await click(within(ask).getByRole('button', { name: '恢复默认' }));
  expect(request.mock.calls.filter(([method, p]) => method === 'POST' && p === '/settings/reset')).toHaveLength(1);
  expect(save.mock.calls).toEqual([[{ wintext: false, web: false, shot: false, n_done: 'card', voiceProvider: 'breeze_cpp', update: true }]]);
  expect(screen.getByTestId('toast').textContent).toBe('已恢复默认设置');
});

it('恢复默认 without the background service says which settings it leaves, and resets the rest', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  render(<Harness d={d} agentdOff><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  expect(screen.getByRole('dialog').textContent).toMatch(/后台服务未运行.*免打扰时段/);
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
  expect(save).toHaveBeenCalledWith({ wintext: false, web: false, shot: false });
  expect(request).not.toHaveBeenCalled();
});

it('deletes all local data only after the confirm, with agentd down too', async () => {
  const wipe = vi.spyOn(window.agenticComplex!.settings, 'wipeLocalData');
  render(<Harness d={d} agentdOff><DataSections /></Harness>);
  await click(screen.getByRole('button', { name: '删除全部' }));
  expect(wipe).not.toHaveBeenCalled();
  await click(within(screen.getByRole('dialog', { name: '确认删除所有本地数据？' })).getByRole('button', { name: '删除全部' }));
  expect(wipe).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('toast').textContent).toBe('已删除所有本地数据');
});

it('switches history retention through a PUT', async () => {
  render(<Harness d={d}><DataSections /></Harness>);
  await click(within(screen.getByRole('radiogroup', { name: '历史记录保留时长' })).getByRole('radio', { name: '30 天' }));
  expect(sent('PUT', '/character/runtime')).toMatchObject({ history_retention: '30d' });
});

it('saves and removes the API key for the provider on screen', async () => {
  render(<Harness d={{ ...d, models: { ...d.models, provider: 'anthropic' } }}><PiSections /></Harness>);
  // A saved key shows 已保存 until 替换 opens the field.
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '替换' }));
  fireEvent.change(document.querySelector('input[aria-label="API Key"]')!, { target: { value: 'sk-ant-0123456789' } });
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '保存' }));
  expect(sent('POST', '/model/settings')).toEqual({ provider: 'anthropic', api_key: 'sk-ant-0123456789' });
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '移除' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
  expect(request.mock.calls.filter((c) => c[1] === '/model/settings').at(-1)?.[2]).toEqual({ provider: 'anthropic', clear_key: true });
});

it('lists the blacklist and adds, removes and restores through /blacklist', async () => {
  const reload = vi.fn();
  render(<Harness d={d} reload={reload}><SeeGroup /><FeatureRows /></Harness>);
  expect(screen.getByText(/网站 │ icbc\.com\.cn/)).toBeTruthy();
  await click(screen.getByRole('button', { name: '移除 icbc.com.cn' }));
  expect(sent('DELETE', '/blacklist')).toEqual({ field: 'domains', value: 'icbc.com.cn' });
  fireEvent.change(screen.getByLabelText('要排除的内容'), { target: { value: '微信' } });
  await click(screen.getByRole('switch', { name: '同时删除既有记录' }));
  await click(screen.getByRole('button', { name: '添加' }));
  expect(sent('POST', '/blacklist')).toBeUndefined();
  const ask = screen.getByRole('dialog', { name: '添加「微信」并删除既有记录？' });
  expect(ask.textContent).toContain('删除后无法恢复');
  expect(ask.textContent).toContain('将删除来自这些窗口的活动、上下文、观察记录与操作时间线，连同由此生成的活动摘要、工作记录与记忆。由这些窗口和其他窗口一起生成的日总结、周总结和项目会整条删除，你改过目标的项目也一样。删除后无法恢复。');
  await click(within(ask).getByRole('button', { name: '添加并删除' }));
  expect(sent('POST', '/blacklist')).toEqual({ field: 'app_names', value: '微信', delete_existing: true });
  expect(reload).toHaveBeenLastCalledWith('purged');
  expect(screen.getByTestId('toast').textContent).toBe('已添加「微信」，并已删除相关的 4 条既有记录及其关联的活动摘要、工作记录与记忆');
  await click(screen.getByRole('button', { name: '恢复默认排除' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
  expect(sent('POST', '/blacklist/defaults')).toEqual({});
});

it('switches to allow mode and adds and removes allow entries with list allow', async () => {
  render(<Harness d={d}><SeeGroup /><FeatureRows /></Harness>);
  await click(within(screen.getByRole('radiogroup', { name: '名单过滤模式' })).getByRole('radio', { name: '仅允许名单' }));
  expect(sent('POST', '/blacklist/mode')).toEqual({ mode: 'allow' });
  // The mock keeps the mode across tests; put it back before the next one reads it.
  await window.agenticComplex!.agentd.request('POST', '/blacklist/mode', { mode: 'deny' });
  cleanup();
  render(<Harness d={{ ...d, blacklist: { ...d.blacklist, mode: 'allow' } }}><SeeGroup /><FeatureRows /></Harness>);
  expect(screen.getByText('允许读取的应用与网站')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '恢复默认排除' })).toBeNull();
  await click(screen.getByRole('button', { name: '移除 github.com' }));
  expect(sent('DELETE', '/blacklist')).toEqual({ list: 'allow', field: 'domains', value: 'github.com' });
  fireEvent.change(screen.getByLabelText('要读取的内容'), { target: { value: 'Xcode' } });
  await click(screen.getByRole('button', { name: '添加' }));
  expect(sent('POST', '/blacklist')).toEqual({ list: 'allow', field: 'app_names', value: 'Xcode' });
  expect(screen.getByTestId('toast').textContent).toBe('已添加「Xcode」');
});

it('deletes recent records and the activity log, says how many, and drops the cached reads of them', async () => {
  const reload = vi.fn();
  render(<Harness d={d} reload={reload}><FeatureRows /></Harness>);
  await click(screen.getByRole('button', { name: '1 小时' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
  expect(request).toHaveBeenCalledWith('DELETE', '/observation?range=1h', undefined, undefined);
  expect(screen.getByTestId('toast').textContent).toBe('已删除最近 1 小时 的屏幕观察记录（共 28 条）');
  expect(reload.mock.calls).toEqual([['purged']]);
  expect(document.querySelector('[data-row="delact"]')?.textContent).toContain('对话轮次的执行轨迹');
  await click(screen.getByRole('button', { name: '清空' }));
  const ask = screen.getByRole('dialog');
  expect(ask.textContent).toContain('将删除全部屏幕观察记录、操作时间线、活动摘要与衍生记忆，以及全部对话轮次的执行轨迹。');
  await click(within(ask).getByRole('button', { name: '清空' }));
  expect(request).toHaveBeenCalledWith('DELETE', '/attention', undefined, undefined);
  expect(screen.getByTestId('toast').textContent).toBe('已清空活动记录 1180 条、执行轨迹 96 条');
  expect(reload.mock.calls).toEqual([['purged'], ['purged']]);
});

const searching = (): Loaded => {
  const caps = d.runtime.capabilities as { features: Record<string, unknown> };
  return { ...d, runtime: { ...d.runtime, capabilities: { ...caps, features: { ...caps.features,
    web_access: { mode: 'search', search_via: 'agentd', fetch_via: null, backend_required: true } } } } as WireRuntimePublic };
};

it('asks before another service drops the saved key, and keeps the service when the ask is canceled', async () => {
  request.mockImplementation((method, p, body) =>
    p === '/agent/web-search'
      ? Promise.resolve({ status: 200, body: method === 'GET' ? { provider: 'brave', url: null, key_set: true } : { provider: 'tavily', url: null, key_set: false } } as never)
      : createFakeBridge({ surface: 'main', still: true }).agentd.request(method, p, body));
  render(<Harness d={searching()}><AgentActSection /></Harness>);
  await act(async () => {});
  const choose = async () => {
    await click(within(document.querySelector('[data-row="webSearchProvider"]') as HTMLElement).getByRole('button', { name: '搜索服务' }));
    await click(within(screen.getByRole('listbox', { name: '搜索服务' })).getByRole('option', { name: /^Tavily/ }));
  };
  await choose();
  expect(sent('PUT', '/agent/web-search')).toBeUndefined();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  expect(sent('PUT', '/agent/web-search')).toBeUndefined();
  expect((document.querySelector('[data-row="webSearchProvider"]') as HTMLElement).textContent).toContain('Brave');
  await choose();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toEqual({ provider: 'tavily' });
});

it('stores a voice token once, tests without sending it again, and removes it only after a confirm', async () => {
  render(<Harness d={d}><TtsSecretRows pending={false} waiting={false} service="tts" /></Harness>);
  const field = () => screen.queryByLabelText('令牌', { selector: 'input' }) as HTMLInputElement | null;
  await click(screen.getByRole('button', { name: '替换' }));
  expect([field()!.type, field()!.value]).toEqual(['password', '']);
  fireEvent.change(field()!, { target: { value: 'secret' } });
  await click(screen.getByRole('button', { name: '保存' }));
  expect(sent('POST', '/voice/token')).toEqual({ token: 'secret' });
  expect(field()).toBeNull();
  expect(screen.getByTestId('toast').textContent).not.toContain('secret');
  await click(screen.getByRole('button', { name: '测试' }));
  expect(sent('POST', '/voice/test')).toEqual({});
  request.mockClear();
  await click(screen.getByRole('button', { name: '移除' }));
  expect(sent('POST', '/voice/token')).toBeUndefined();
  request.mockResolvedValueOnce({ status: 503, body: { error: 'secret_store_unavailable' }, error: { code: 'secret_store_unavailable' } } as never);
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
  expect(sent('POST', '/voice/token')).toEqual({ token: '' });
  expect(screen.getByTestId('toast').textContent).toContain('未能移除令牌');
});

it('removes the web search key only after a confirm', async () => {
  const body = { provider: 'brave', url: null, key_set: true };
  request.mockImplementation((_, p) => Promise.resolve({ status: 200, body: p === '/agent/web-search' ? body : {} } as never));
  render(<Harness d={searching()}><AgentActSection /></Harness>);
  await act(async () => {});
  await click(within(document.querySelector<HTMLElement>('[data-row="webSearchKey"]')!).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toBeUndefined();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toEqual({ key: '' });
});

it.each([
  ['/motion/settings', { backend: 'generated' }, {}, <MotionTokenRow key="motion" pending={false} configured />],
  ['/mocap/settings', { engine: 'gem_x' }, { engine: 'gem_x' }, <MocapTokenRow key="mocap" pending={false} app={false} />],
])('移除 clears the token saved at %s', async (path, src, rest, row) => {
  request.mockImplementation((method) => Promise.resolve({ status: 200, body: { ...src, token_set: method === 'GET', ambient: false, parameters: {}, ranges: {} } } as never));
  render(<Harness d={d}>{row}</Harness>);
  await click(await screen.findByRole('button', { name: '移除' }));
  expect(sent('PUT', path)).toBeUndefined();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', path)).toEqual({ ...rest, token: '' });
  expect(screen.getByLabelText(/令牌/, { selector: 'input' })).toBeTruthy();
});

it('uninstalls the approval hook only after a confirm', async () => {
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(within(document.querySelector<HTMLElement>('[data-row="hooks"]')!).getByRole('button', { name: '卸载' }));
  expect(sent('POST', '/integrations/hooks/disconnect')).toBeUndefined();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '卸载' }));
  expect(sent('POST', '/integrations/hooks/disconnect')).toEqual({ target: 'claude' });
});

describe('hot keys', () => {
  const record = async (combo: string) => {
    const { settings } = window.agenticComplex!;
    vi.spyOn(settings, 'recordHotkey').mockResolvedValue(combo);
    const check = vi.spyOn(settings, 'validateHotkey');
    const save = vi.spyOn(settings, 'save');
    render(<Harness d={d}><KeysGroup /></Harness>);
    await click(within(document.querySelector<HTMLElement>('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    return { check, save };
  };

  it('records, checks, then saves', async () => {
    const { check, save } = await record('⌃⌥J');
    expect(check).toHaveBeenCalledWith('hk_hide', '⌃⌥J');
    expect(save).toHaveBeenCalledWith({ hk_hide: '⌃⌥J' });
  });

  it('saves nothing when the shell says the combo is taken', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'validateHotkey').mockResolvedValue({ ok: false, conflictWith: '切换全局鼠标穿透' });
    const { save } = await record('⌃⌥P');
    expect(screen.getByTestId('toast').textContent).toContain('⌃⌥P 已被「切换全局鼠标穿透」占用');
    expect(save).not.toHaveBeenCalled();
  });

  // On Windows the main window's ⌘2 is Ctrl+2, which a recording returns as ⌃2.
  it.each([['mac', '⌘F', '⌘F 已被「搜索设置」占用'], ['windows', '⌃2', 'Ctrl+2 已被「']] as const)("refuses a combo the main window's own keys use on %s", async (platform, combo, said) => {
    window.agenticComplex = { ...window.agenticComplex!, platform };
    const { save } = await record(combo);
    expect(screen.getByTestId('toast').textContent).toContain(said);
    expect(save).not.toHaveBeenCalled();
  });
});

it('creates a scope from two picked folders and revokes by scope_id', async () => {
  const root = { handle: 'h-root', displayName: '周报' };
  const out = { handle: 'h-out', displayName: '产物' };
  vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(screen.getByRole('button', { name: '添加文件夹' }));
  expect(sent('POST', '/agent/scopes')).toEqual({ roots: [root], output_root: out });
  // An added folder has no expiry (agentd answers null).
  expect(screen.getByText('撤销前有效')).toBeTruthy();
  await click(screen.getByRole('button', { name: '撤销授权' }));
  // agentd's revoke stops every run and clears what the continuous observation and the memory journal hold, not only this scope's.
  const ask = screen.getByRole('dialog').textContent;
  for (const what of ['用到这个文件夹的任务与对话都将中止', '记忆整理记录中的原文引用将被清除']) expect(ask).toContain(what);
  for (const gone of ['分析上下文', '观察摘要']) expect(ask).not.toContain(gone);
  expect(ask).not.toContain('用这个范围的任务会停下');
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '撤销授权' }));
  expect(sent('POST', `/agent/scopes/${d.scopes[0]!.scope_id}/revoke`)).toEqual({});
});

it.each([
  ['voiceProvider', ['openai_speech'], '正在重启后台服务以更改「语音接口」'],
  ['plugins.card_game', [true, false], '正在重启后台服务以关闭「和角色打牌」'],
] as const)('says the backend restarts for a saved %s until a newer one runs, and leads to 诊断 when it does not come back', async (id, picks, line) => {
  const app = window.agenticComplex!.app;
  const snap = await app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  let model!: ReturnType<typeof useSettings>['model'];
  const Model = () => ((model = useSettings().model), null);
  const bar = (over: Partial<SettingsHostProps>) => <Harness d={d} {...over}><Model /><ApplyBar /></Harness>;
  const { rerender } = render(bar({ agentdStartedAt: 1 }));
  for (const v of picks) await act(async () => void (await model.save({ [id]: v }, id)));
  expect(screen.getByRole('status').textContent).toContain(line);
  rerender(bar({ agentdStartedAt: 1, agentdOff: true }));
  expect(screen.getByRole('status').textContent).toContain(line);
  act(() => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'failed' } } }));
  expect(screen.getByRole('status').textContent).toContain('后台服务没有恢复');
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
  rerender(bar({ agentdStartedAt: Date.now() + 86_400_000 }));
  expect(screen.getByRole('status').textContent).toBe('');
});

it('no longer names a saved switch as under way once the restart for it failed', async () => {
  const app = window.agenticComplex!.app;
  const snap = await app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  let model!: ReturnType<typeof useSettings>['model'];
  const Model = () => ((model = useSettings().model), null);
  render(<Harness d={d} agentdStartedAt={1}><Model /></Harness>);
  for (const v of [true, false]) await act(async () => void (await model.save({ 'plugins.card_game': v }, 'plugins.card_game')));
  expect(Object.keys(model.pending)).toEqual(['plugins.card_game']);
  act(() => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'failed' } } }));
  expect(model.pending).toEqual({});
});

it('says it did not come back, and leads to 诊断, when the shell could not read its config and never starts it', async () => {
  const app = window.agenticComplex!.app;
  const snap = await app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  render(<Harness d={d} agentdOff><ApplyBar /></Harness>);
  act(() => push({ ...snap, config_error: 'bad json', processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'stopped' } } }));
  expect(screen.getByText('后台服务没有恢复')).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
});

it('asks before 智能体会话 goes off, counting what its reading deletes, then writes both off; cancel writes nothing', async () => {
  const on = { ...d, native: { ...d.native, saved: { ...d.native.saved, 'plugins.coding_sessions': true, agent_sessions: true } } };
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  const preview = vi.spyOn(window.agenticComplex!.settings, 'previewDestructive');
  render(
    <InFeatures>
      <Harness d={on} item="plugins.coding_sessions"><FeatureBoard /></Harness>
    </InFeatures>,
  );
  const toggle = () => screen.getByRole('button', { name: '关闭' });
  await screen.findByRole('button', { name: '关闭' });
  await click(toggle());
  let dialog = await screen.findByRole('dialog');
  expect(preview).toHaveBeenCalledWith('agent_sessions');
  await waitFor(() => expect(dialog.textContent).toContain('将删除共 188 条已收集的智能体会话内容、屏幕观察记录和由此生成的记忆；全部日报和周报也会一并删除'));
  await click(within(dialog).getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await click(toggle());
  dialog = await screen.findByRole('dialog');
  await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ agent_sessions: false, 'plugins.coding_sessions': false });
});

it('MotionTokenRow saves one switch while the save of another is out, and neither answer undoes the other', async () => {
  pluginsOn('motion_generation');
  const src = { backend: 'generated', token_set: false, ambient: false, parameters: {}, ranges: { steps: { min: 1, max: 10, default: 8 } } };
  const answers: Array<(body: object) => void> = [];
  request.mockImplementation((method) => (method === 'GET' ? Promise.resolve({ status: 200, body: src } as never) : new Promise((done) => answers.push((body) => done({ status: 200, body: { ...src, ...body } } as never)))));
  render(<Harness d={d}><MotionTokenRow pending={false} configured /></Harness>);
  const [realtime, ambient] = await screen.findAllByRole('switch');
  await waitFor(() => expect(realtime!.getAttribute('aria-checked')).toBe('true'));  // both wait for the settings
  await click(ambient!);
  await click(realtime!);
  expect(request.mock.calls.filter(([method]) => method === 'PUT').map(([, , body]) => body)).toEqual([{ ambient: true }, { backend: 'game' }]);
  await act(async () => answers[1]!({ backend: 'game' }));
  await act(async () => answers[0]!({ ambient: true }));
  expect(realtime!.getAttribute('aria-checked')).toBe('false');
});

it('MotionTokenRow keeps a newer number when an earlier save answers late, and opens the numbers once the service answers', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  pluginsOn('motion_generation');
  let ranges = {};
  const answers: Array<() => void> = [];
  const sent: unknown[] = [];
  const reply = (parameters: object) => ({ status: 200, body: { backend: 'generated', token_set: false, ambient: false, parameters, ranges } }) as never;
  vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, _path, body) => {
    if (method === 'GET') return Promise.resolve(reply({}));
    const { parameters } = body as { parameters: object };
    sent.push(parameters);
    return new Promise((done) => answers.push(() => done(reply(parameters))));
  });
  const type = (name: string, value: string) => {
    const box = screen.getByRole('spinbutton', { name });
    fireEvent.change(box, { target: { value } });
    fireEvent.blur(box);
  };
  render(<Harness d={d}><MotionTokenRow pending={false} configured /></Harness>);
  const steps = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '去噪步数' });
  expect(steps.disabled).toBe(true);
  const weight = { min: 0, max: 5, default: 2 };
  // The poll starts on the fake clock before it is moved.
  await act(async () => {});
  ranges = { steps: { min: 1, max: 10, default: 8 }, text_weight: weight, path_weight: weight };
  await act(async () => {});
  await act(() => vi.advanceTimersByTimeAsync(3100));
  expect(steps.disabled).toBe(false);
  type('去噪步数', '6');
  type('听从描述的程度', '2.5');
  await act(async () => answers[0]!());
  type('听从路线的程度', '3');
  expect(sent.at(-1)).toEqual({ steps: 6, text_weight: 2.5, path_weight: 3 });
});
