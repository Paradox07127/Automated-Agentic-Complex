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
import { ScopeList } from '../../src/pages/settings/ScopeList';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings, WireScope } from '../../src/pages/settings/wire';
import { isDisabled, whyOff } from './dom';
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

const status = () => screen.getAllByRole('status')[0]!;

it('shows private keys, cards and ID numbers even when no email or phone was masked', () => {
  const redactions = { key: 2, private_key: 3, card: 7, id_card: 11, ssn: 13, email: 0, phone: 0 };
  const diag = diagView({ ...DIAG_STATE, budget: { ...DIAG_STATE.budget, redactions } });
  render(<Harness d={d} diag={diag} foot><SeeGroup /></Harness>);
  const row = screen.getByRole('group', { name: '发送前脱敏敏感信息' });
  expect(row.textContent).toMatch(/密钥与密码\s*5/);
  expect(row.textContent).toMatch(/卡号与证件\s*31/);
});

it.each([
  [{ total: 214, counts: {} }, '将删除共 214 条已收集的'],
  [null, '条数未知'],
])('asks before a reading goes off, saying how much is deleted, then saves (count %j)', async (count, said) => {
  const { settings } = window.agenticComplex!;
  vi.spyOn(settings, 'previewDestructive').mockImplementation(async () => count ?? Promise.reject({ code: 'failed' }));
  const save = vi.spyOn(settings, 'save');
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(screen.getByRole('switch', { name: '读取屏幕文字' }));
  const dialog = screen.getByRole('alertdialog', { name: '关闭「读取屏幕文字」并删除已收集的内容？' });
  expect(dialog.textContent).toContain(said);
  expect(save).not.toHaveBeenCalled();
  await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
  expect(save).toHaveBeenCalledWith({ wintext: false });
});

it('恢复默认 puts every setting back but the ones marked to stay, agentd\'s own too', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  const changed = { wintext: null, bgshot: null, login: true, uiLang: 'ja', 'rnd.bloom': false, 'beh.stay': 'stay', n_done: 'silent', voiceProvider: 'openai_speech', update: false };
  request.mockImplementation((method, p) => Promise.resolve({ status: 200, body: p === '/settings/reset' ? { rows: method === 'GET' ? ['quiet_hours'] : [] } : {} } as never));
  render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, ...changed } } }}><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  const ask = screen.getByRole('alertdialog');
  expect(ask.textContent).toContain('免打扰时段');
  expect(ask.textContent).toContain('由此得出的记忆');
  expect(sent('POST', '/settings/reset')).toBeUndefined();
  expect(request.mock.calls.some(([method]) => method === 'POST')).toBe(false);
  await click(within(ask).getByRole('button', { name: '恢复默认' }));
  expect(request.mock.calls.filter(([method, p]) => method === 'POST' && p === '/settings/reset')).toHaveLength(1);
  expect(save.mock.calls).toEqual([[{ wintext: false, shot: false, bgshot: false, 'rnd.bloom': true, 'beh.stay': 'roam', n_done: 'card', voiceProvider: 'breeze_cpp', update: true }]]);
  expect(screen.getByText('已恢复全部默认设置')).toBeTruthy();
});

it('恢复默认 lists an unmuted voice reply switch under 将开启, not 将关闭', async () => {
  request.mockImplementation((_method, p) => Promise.resolve({ status: 200, body: p === '/settings/reset' ? { rows: [] } : {} } as never));
  render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, mute: true } } }}><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  const ask = screen.getByRole('alertdialog');
  expect(ask.textContent).toMatch(/将开启：.*角色语音输出/);
  expect(ask.textContent).not.toMatch(/将关闭：.*角色语音输出/);
});

it('恢复默认 without the background service says which settings it leaves, and resets the rest', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  render(<Harness d={d} agentdOff><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  expect(screen.getByRole('alertdialog').textContent).toMatch(/后台服务未运行.*免打扰时段/);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '恢复默认' }));
  expect(save).toHaveBeenCalledWith({ wintext: false, shot: false });
  expect(request).not.toHaveBeenCalled();
});

it('deletes all local data only after the confirm, with agentd down too', async () => {
  const wipe = vi.spyOn(window.agenticComplex!.settings, 'wipeLocalData');
  render(<Harness d={d} agentdOff><DataSections /></Harness>);
  await click(screen.getByRole('button', { name: '删除全部' }));
  expect(wipe).not.toHaveBeenCalled();
  await click(within(screen.getByRole('alertdialog', { name: '确认删除所有本地数据？' })).getByRole('button', { name: '删除全部' }));
  expect(wipe).toHaveBeenCalledTimes(1);
  expect(screen.getByText('已删除所有本地数据')).toBeTruthy();
});

it('saves history retention with the other settings, not in agentd', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  render(<Harness d={d}><DataSections /></Harness>);
  await click(within(screen.getByRole('radiogroup', { name: '历史记录保留时长' })).getByRole('radio', { name: '30 天' }));
  expect(save).toHaveBeenCalledWith({ archive: '30d' });
});

it('saves and removes the API key for the provider on screen', async () => {
  render(<Harness d={{ ...d, models: { ...d.models, provider: 'anthropic' } }}><PiSections /></Harness>);
  // A saved key shows 已保存 until 替换 opens the field.
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '替换' }));
  fireEvent.change(document.querySelector('input[aria-label="API Key"]')!, { target: { value: 'sk-ant-0123456789' } });
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '保存' }));
  expect(sent('POST', '/model/settings')).toEqual({ provider: 'anthropic', api_key: 'sk-ant-0123456789' });
  await click(within(document.querySelector('[data-row="apikey"]')!).getByRole('button', { name: '移除' }));
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(request.mock.calls.filter((c) => c[1] === '/model/settings').at(-1)?.[2]).toEqual({ provider: 'anthropic', clear_key: true });
});

it('a double click on 移除 in 隐私排除 takes out one entry, not the next one too', async () => {
  const two = { ...d.blacklist, domains: ['a.example', 'b.example'] };
  const { rerender } = render(<Harness d={{ ...d, blacklist: two }}><SeeGroup /><FeatureRows /></Harness>);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '移除 a.example' }), { detail: 1 }));
  // The list is read again between the clicks, and the next entry moves under the pointer.
  rerender(<Harness d={{ ...d, blacklist: { ...two, domains: ['b.example'] } }}><SeeGroup /><FeatureRows /></Harness>);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '移除 b.example' }), { detail: 2 }));
  expect(request.mock.calls.filter((c) => c[0] === 'DELETE' && c[1] === '/blacklist').map((c) => c[2])).toEqual([{ field: 'domains', value: 'a.example' }]);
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
  const ask = screen.getByRole('alertdialog', { name: '添加「微信」并删除既有记录？' });
  expect(ask.textContent).toContain('删除后无法恢复');
  expect(ask.textContent).toContain('将删除来自这些窗口的活动、上下文、观察记录与操作时间线，连同由此生成的活动摘要、工作记录与记忆。由这些窗口和其他窗口一起生成的日总结、周总结和项目会整条删除，你改过目标的项目也一样。排除网站或标题时，关着「读取屏幕文字」期间记下的你打的字没有窗口信息，也会一并删除。已记录的主动发言会全部清空文字。删除后无法恢复。');
  await click(within(ask).getByRole('button', { name: '添加并删除' }));
  expect(sent('POST', '/blacklist')).toEqual({ field: 'app_names', value: '微信', delete_existing: true });
  expect(reload).toHaveBeenLastCalledWith('purged');
  expect(screen.getByText('已添加「微信」，并已删除相关的 4 条既有记录及其关联的活动摘要、工作记录与记忆')).toBeTruthy();
  await click(screen.getByRole('button', { name: '恢复默认排除' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复默认' }));
  expect(sent('POST', '/blacklist/defaults')).toEqual({});
});

it('shows a window title kept as a pattern with a word to write it again, and removes it', async () => {
  render(<Harness d={{ ...d, blacklist: { ...d.blacklist, title_patterns: ['^工资'] } }}><SeeGroup /><FeatureRows /></Harness>);
  expect(screen.getByText('旧写法，请重写 │ ^工资')).toBeTruthy();
  await click(screen.getByRole('button', { name: '移除 ^工资' }));
  expect(sent('DELETE', '/blacklist')).toEqual({ field: 'title_patterns', value: '^工资' });
});

it('shows a list of the only windows to read of an earlier version by its name, and removes it', async () => {
  render(<Harness d={{ ...d, blacklist: { ...d.blacklist, mode: ['allow'] } }}><SeeGroup /><FeatureRows /></Harness>);
  expect(screen.getByText('已取消，移除后名单外的都会看 │ 仅允许名单')).toBeTruthy();
  await click(screen.getByRole('button', { name: '移除 仅允许名单' }));
  expect(sent('DELETE', '/blacklist')).toEqual({ field: 'mode', value: 'allow' });
});

it('deletes recent records and the activity log, says how many, and drops the cached reads of them', async () => {
  const reload = vi.fn();
  render(<Harness d={d} reload={reload}><FeatureRows /></Harness>);
  await click(screen.getByRole('button', { name: '1 小时' }));
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
  expect(request).toHaveBeenCalledWith('DELETE', '/observation?range=1h', undefined, undefined);
  expect(screen.getByText('已删除最近 1 小时 的屏幕观察记录（共 28 条）')).toBeTruthy();
  expect(reload.mock.calls).toEqual([['purged']]);
  expect(document.querySelector('[data-row="delact"]')?.textContent).toContain('对话轮次的执行轨迹');
  await click(screen.getByRole('button', { name: '清空' }));
  const ask = screen.getByRole('alertdialog');
  expect(ask.textContent).toContain('将删除全部屏幕观察记录、操作时间线、活动摘要与衍生记忆，以及全部对话轮次的执行轨迹。');
  await click(within(ask).getByRole('button', { name: '清空' }));
  expect(request).toHaveBeenCalledWith('DELETE', '/attention', undefined, undefined);
  expect(screen.getByText('已清空活动记录 1180 条、执行轨迹 96 条')).toBeTruthy();
  expect(reload.mock.calls).toEqual([['purged'], ['purged']]);
});

const searching = (): Loaded => ({ ...d, runtime: { ...d.runtime, web: { search_via: 'agentd', fetch_via: null, backend_required: true } } });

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
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }));
  expect(sent('PUT', '/agent/web-search')).toBeUndefined();
  expect((document.querySelector('[data-row="webSearchProvider"]') as HTMLElement).textContent).toContain('Brave');
  await choose();
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toEqual({ provider: 'tavily' });
});

it('stores a voice token once, tests without sending it again, and removes it only after a confirm', async () => {
  render(<Harness d={d}><TtsSecretRows pending={false} service="tts_api" /></Harness>);
  const field = () => screen.queryByLabelText('令牌', { selector: 'input' }) as HTMLInputElement | null;
  await click(screen.getByRole('button', { name: '替换' }));
  expect([field()!.type, field()!.value]).toEqual(['password', '']);
  fireEvent.change(field()!, { target: { value: 'secret' } });
  await click(screen.getByRole('button', { name: '保存' }));
  expect(sent('POST', '/voice/token')).toEqual({ token: 'secret', service: 'tts_api' });
  expect(field()).toBeNull();
  expect(document.body.textContent).not.toContain('secret');
  await click(screen.getByRole('button', { name: '测试' }));
  expect(sent('POST', '/voice/test')).toEqual({});
  request.mockClear();
  await click(screen.getByRole('button', { name: '移除' }));
  expect(sent('POST', '/voice/token')).toBeUndefined();
  request.mockResolvedValueOnce({ status: 503, body: { error: 'secret_store_unavailable' }, error: { code: 'secret_store_unavailable' } } as never);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(sent('POST', '/voice/token')).toEqual({ token: '', service: 'tts_api' });
  expect(screen.getByText(/未能移除令牌/)).toBeTruthy();
});

it('removes the web search key only after a confirm', async () => {
  const body = { provider: 'brave', url: null, key_set: true };
  request.mockImplementation((_, p) => Promise.resolve({ status: 200, body: p === '/agent/web-search' ? body : {} } as never));
  render(<Harness d={searching()}><AgentActSection /></Harness>);
  await act(async () => {});
  await click(within(document.querySelector<HTMLElement>('[data-row="webSearchKey"]')!).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toBeUndefined();
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', '/agent/web-search')).toEqual({ key: '' });
});

describe.each(['token_set', 'token_elsewhere'])('a kept token, %s', (kept) => it.each([
  ['/motion/settings', {}, <MotionTokenRow key="motion" pending={false} app={false} configured up />],
  ['/mocap/settings', { include_hands: false }, <MocapTokenRow key="mocap" pending={false} app={false} />],
])('移除 clears it at %s', async (path, src, row) => {
  request.mockImplementation((method) => Promise.resolve({ status: 200, body: { ...src, token_set: false, token_elsewhere: false, ...(method === 'GET' && { [kept]: true }), ranges: {} } } as never));
  render(<Harness d={d}>{row}</Harness>);
  await click(await screen.findByRole('button', { name: '移除' }));
  expect(sent('PUT', path)).toBeUndefined();
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(sent('PUT', path)).toEqual({ token: '' });
  expect(screen.getByLabelText(/令牌/, { selector: 'input' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '移除' })).toBeNull();
}));

it('uninstalls the approval hook only after a confirm', async () => {
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(within(document.querySelector<HTMLElement>('[data-row="hooks"]')!).getByRole('button', { name: '卸载' }));
  expect(sent('POST', '/integrations/hooks/disconnect')).toBeUndefined();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '卸载' }));
  expect(sent('POST', '/integrations/hooks/disconnect')).toEqual({ target: 'claude' });
});

it('says in the interface language why the approval hook stayed', async () => {
  const answer = request.getMockImplementation()!;
  request.mockImplementation(((method, p, body) =>
    method === 'POST' ? Promise.resolve({ status: 500, body: null, error: { code: 'hook_settings_write_failed' } } as never) : answer(method, p, body)) as typeof answer);
  render(<Harness d={d}><FeatureRows /></Harness>);
  await click(within(document.querySelector<HTMLElement>('[data-row="hooks"]')!).getByRole('button', { name: '卸载' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '卸载' }));
  expect(screen.getByText('无法读取或写入配置文件', { exact: false })).toBeTruthy();
});

describe('hot keys', () => {
  it('says why the keys of every row wait while one is recorded, and why nothing is left to reset', async () => {
    vi.spyOn(window.agenticComplex!.settings, 'recordHotkey').mockReturnValue(new Promise(() => {}));
    render(<Harness d={d}><KeysGroup /></Harness>);
    const reset = screen.getByRole('button', { name: '快捷键全部恢复默认' });
    expect([isDisabled(reset), whyOff(reset)]).toEqual([true, '当前均为默认值']);
    const row = (id: string) => within(document.querySelector<HTMLElement>(`[data-row="${id}"]`)!);
    await click(row('hk_hide').getByRole('button', { name: '更改' }));
    for (const key of [row('hk_hide').getByRole('button', { name: '清除' }), row('hk_quick').getByRole('button', { name: '清除' })])
      expect([isDisabled(key), whyOff(key)]).toEqual([true, '正在录制快捷键']);
  });

  it('clears for good a key the system refused', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    d.native.saved.hk_hide = '';
    d.native.statuses.hk_hide = '⌃⌥H 已被占用';
    render(<Harness d={d}><KeysGroup /></Harness>);
    await click(within(document.querySelector<HTMLElement>('[data-row="hk_hide"]')!).getByRole('button', { name: '清除' }));
    expect(save).toHaveBeenCalledWith({ hk_hide: '' });
  });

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
    const { check, save } = await record('control+option+j');
    expect(check).toHaveBeenCalledWith('hk_hide', 'control+option+j');
    expect(save).toHaveBeenCalledWith({ hk_hide: 'control+option+j' });
  });

  it.each([['mac', 'command+f', '⌘F 已被「搜索当前页」占用'], ['windows', 'control+2', 'Ctrl+2 已被「搜索当前页」占用']] as const)('saves nothing when the shell says the combo is taken on %s', async (platform, combo, said) => {
    window.agenticComplex = { ...window.agenticComplex!, platform };
    vi.spyOn(window.agenticComplex.settings, 'validateHotkey').mockResolvedValue({ ok: false, conflictWith: '搜索当前页' });
    const { save } = await record(combo);
    expect(screen.getByText(said, { exact: false })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it('offers the input-switch quick fix only when no other shortcut already holds it', async () => {
    d.native.saved.hk_hide = 'control+space';
    const { unmount } = render(<Harness d={d}><KeysGroup /></Harness>);
    const hideRow = () => within(document.querySelector<HTMLElement>('[data-row="hk_hide"]')!);
    expect(hideRow().queryByRole('button', { name: /改用/ })).toBeNull();
    unmount();

    d.native.saved.hk_quick = 'control+option+k';
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    render(<Harness d={d}><KeysGroup /></Harness>);
    await click(hideRow().getByRole('button', { name: /改用/ }));
    expect(save).toHaveBeenCalledWith({ hk_hide: 'control+option+space' });
  });

  it('locks Reset All while recording, cancels the native recorder on unmount, and ignores late completions', async () => {
    let finish!: (combo: string | null) => void;
    const { settings } = window.agenticComplex!;
    const recordSpy = vi.spyOn(settings, 'recordHotkey').mockImplementation((id) =>
      id === null ? Promise.resolve(null) : new Promise((resolve) => { finish = resolve; }),
    );
    const check = vi.spyOn(settings, 'validateHotkey');
    const save = vi.spyOn(settings, 'save');
    d.native.saved.hk_hide = 'control+option+j';
    const { unmount } = render(<Harness d={d}><KeysGroup /></Harness>);
    const reset = screen.getByRole('button', { name: '快捷键全部恢复默认' });
    expect(isDisabled(reset)).toBe(false);
    await click(within(document.querySelector<HTMLElement>('[data-row="hk_hide"]')!).getByRole('button', { name: '更改' }));
    expect([isDisabled(reset), whyOff(reset)]).toEqual([true, '正在录制快捷键']);
    unmount();
    expect(recordSpy).toHaveBeenCalledWith(null);
    await act(async () => { finish('control+option+k'); });
    expect(check).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});

it('creates a scope from two picked folders and revokes by scope_id', async () => {
  const root = { handle: 'h-root', displayName: '周报' };
  const out = { handle: 'h-out', displayName: '产物' };
  vi.spyOn(window.agenticComplex!.files, 'pickFolder').mockResolvedValueOnce(root).mockResolvedValueOnce(out);
  render(<Harness d={d}><ScopeList /></Harness>);
  await click(screen.getByRole('button', { name: '添加文件夹' }));
  expect(sent('POST', '/agent/scopes')).toEqual({ roots: [root], output_root: out });
  // An added folder has no expiry (agentd answers null).
  expect(screen.getByText('撤销前有效')).toBeTruthy();
  await click(screen.getByRole('button', { name: '撤销授权' }));
  // agentd's revoke stops every run and clears what the continuous observation and the memory journal hold, not only this scope's.
  const ask = screen.getByRole('alertdialog').textContent;
  for (const what of ['用到这个文件夹的任务与对话都将中止', '记忆整理记录中的原文引用，以及用过这个文件夹的任务的结果标题与摘要，都将被清除']) expect(ask).toContain(what);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '撤销授权' }));
  expect(sent('POST', `/agent/scopes/${d.scopes[0]!.scope_id}/revoke`)).toEqual({});
});

it.each([
  ['svc_motion', [], '正在重启后台服务以更改「动作生成服务」'],
  ['plugins.card_game', [true, false], '正在重启后台服务以关闭「和角色打牌」'],
] as const)('says the backend restarts for a saved %s until a newer one runs, and leads to 诊断 when it does not come back', async (id, picks, line) => {
  const app = window.agenticComplex!.app;
  const snap = await app.runtime();
  let push: (s: typeof snap) => void = () => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  let model!: ReturnType<typeof useSettings>['model'];
  const Model = () => ((model = useSettings().model), null);
  const bar = (over: Partial<SettingsHostProps>) => <Harness d={d} {...over}><Model /><ApplyBar /></Harness>;
  const { rerender } = render(bar({}));
  // A toast is drawn after it.
  for (const v of picks) await act(async () => void (await model.save({ [id]: v }, id)));
  act(() => push({ ...snap, restarting: [id] }));
  expect(status().textContent).toContain(line);
  act(() => push({ ...snap, restarting: [id], restart_waits: ['task', 'coding', 'dailies'] }));
  expect(status().textContent).toContain('等任务、智能体会话、游戏日常结束后重启');
  const restart = vi.spyOn(window.agenticComplex!.supervisor, 'restart').mockResolvedValue();
  fireEvent.click(screen.getByRole('button', { name: '现在就重启' }));
  expect(restart).toHaveBeenCalledWith('agentd');
  act(() => push({ ...snap, restarting: [id] }));
  rerender(bar({ agentdOff: true }));
  expect(status().textContent).toContain(line);
  act(() => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'failed' } } }));
  expect(status().textContent).toContain('后台服务没有恢复');
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
  rerender(bar({}));
  act(() => push(snap));
  expect(status().textContent).toBe('');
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
  const panel = await screen.findByRole('complementary');
  const toggle = () => within(panel).getByRole('switch', { name: '智能体会话' });
  await within(panel).findByRole('switch', { name: '智能体会话' });
  await click(toggle());
  let dialog = await screen.findByRole('alertdialog');
  expect(preview).toHaveBeenCalledWith('agent_sessions');
  await waitFor(() => expect(dialog.textContent).toContain('将删除共 188 条已收集的智能体会话内容、屏幕观察记录和由此生成的记忆；用到它的每日和每周简报也会一并删除'));
  await click(within(dialog).getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await click(toggle());
  dialog = await screen.findByRole('alertdialog');
  await click(within(dialog).getByRole('button', { name: '关闭并删除' }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ agent_sessions: false, 'plugins.coding_sessions': false });
});

it('MotionTokenRow opens the numbers once the service runs, saves each one in its range and gives them back to the service', async () => {
  pluginsOn('motion_generation');
  let ranges = {};
  request.mockImplementation(() => Promise.resolve({ status: 200, body: { token_set: false, token_elsewhere: false, ranges } } as never));
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  const type = async (name: string, value: string) => {
    const box = screen.getByRole('spinbutton', { name });
    fireEvent.change(box, { target: { value } });
    await act(async () => { fireEvent.blur(box); });
  };
  const { rerender } = render(<Harness d={d}><MotionTokenRow pending={false} app={false} configured up={false} /></Harness>);
  const steps = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '去噪步数' });
  await act(async () => {});
  expect(steps.disabled).toBe(true);
  const weight = { min: 0, max: 5, default: 2 };
  ranges = { steps: { min: 1, max: 10, default: 8 }, text_weight: weight, path_weight: weight };
  rerender(<Harness d={d}><MotionTokenRow pending={false} app={false} configured up /></Harness>);
  await waitFor(() => expect(steps.disabled).toBe(false));
  await type('去噪步数', '11');
  expect(save).not.toHaveBeenCalled();
  await type('去噪步数', '6');
  await type('听从描述的程度', '0');
  expect(save.mock.calls).toEqual([[{ motionSteps: 6 }], [{ motionTextWeight: 0 }]]);
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: '听从描述的程度' }).value).toBe('0.0'));
  await click(screen.getByRole('button', { name: '恢复默认' }));
  expect(save.mock.calls.at(-1)).toEqual([{ motionSteps: '', motionTextWeight: '', motionPathWeight: '' }]);
  await waitFor(() => expect(steps.value).toBe('8'));
});

it('恢复默认 whose first read fails says that nothing was put back', async () => {
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  request.mockResolvedValue({ status: 503, body: { error: 'unavailable' } } as never);
  render(<Harness d={d}><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  expect(await screen.findByText(/^没有恢复任何设置：读不到当前设置/)).toBeTruthy();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it('恢复默认 keeps the restart warning instead of a success notice when a reset setting did not apply live', async () => {
  const origSave = window.agenticComplex!.settings.save.bind(window.agenticComplex!.settings);
  vi.spyOn(window.agenticComplex!.settings, 'save').mockImplementation(async (changes) => ({ ...(await origSave(changes)), notApplied: ['rnd.bloom'] }));
  request.mockResolvedValue({ status: 200, body: { rows: [] } } as never);
  render(<Harness d={{ ...d, native: { ...d.native, saved: { ...d.native.saved, 'rnd.bloom': false } } }}><ResetRow /></Harness>);
  await click(screen.getByRole('button', { name: '恢复默认' }));
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '恢复默认' }));
  expect(screen.queryByText(/须重启 Agentic Complex 后生效/)).not.toBeNull();
  expect(screen.queryByText('已恢复全部默认设置')).toBeNull();
});
