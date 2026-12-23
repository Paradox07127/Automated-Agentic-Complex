import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { createQueryClient } from '../../src/data/queryClient';
import type { Task } from '../../src/domain';
import { mockRoutes } from '../../src/mock';
import { pick, TASKS } from '../../src/mock/fixtures';
import { T1, T3 } from '../../src/mock/fixtures/ids';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { toast as pushToast } from '../../src/shell/toast';
import { CmdPalette, stopTask } from '../../src/shell/CmdPalette';
import { CommandBar } from '../../src/shell/CommandBar';
import i18next from '../../src/i18n';
import { navRoute } from '../../src/shell/nav';
import { loadPaletteIndex, paletteItems, usePaletteIndex } from '../../src/shell/CmdPalette.data';
import { look as runLook } from '../../src/shell/desktopOps';
import { visibleRoutes } from '../../src/shell/registry';
import { pluginsOn, pluginsReset } from './plugins';
import { getPlugins, pluginKey, setPlugins } from '../../src/shell/plugins';
import type { SettingValue } from '../../src/bridge';
import type { SettingsSaveResult } from '../../src/bridge/settings';
import { WIRE_SESSIONS } from '../../src/mock/fixtures/wire/work';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

beforeEach(() => vi.mocked(pushToast).mockClear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const serve = () => {
  const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => dispatch(method, path, body));
};

const mount = (onClose = () => {}) =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <CmdPalette routes={visibleRoutes(true)} onClose={onClose} />
    </QueryClientProvider>,
  );

describe('⌘K actions that need the desktop', () => {
  it('a refused look says agentd\'s reason in Chinese', async () => {
    serve();
    vi.spyOn(getBridge().app, 'look').mockRejectedValueOnce({ code: 'blocked', detail: 'secure_input' }).mockRejectedValueOnce({ code: 'failed', detail: 'POST /say status 503 no_llm' });
    await runLook();
    await runLook();
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['屏幕识读未完成：当前处于安全输入状态', '屏幕识读未完成：还没有可用的对话模型，在设置的「AI 引擎」页登录账号或配置模型后再试']);
  });

  it('a shell that has no 屏幕识读 says its own reason, not that agentd is down', async () => {
    serve();
    vi.spyOn(getBridge().app, 'look').mockRejectedValueOnce({ code: 'offline', detail: '这次启动时桌面端没有准备好屏幕识读' }).mockRejectedValueOnce({ code: 'offline', detail: '' });
    await runLook();
    await runLook();
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['屏幕识读未完成：这次启动时桌面端没有准备好屏幕识读', '屏幕识读未完成：后台服务未运行']);
  });
});

describe('⌘K stop', () => {
  const t1 = pick(TASKS, T1);
  // A running job: T1 waits for review, so jobs.py would not cancel it.
  const job: Task = { ...t1, id: T3, job_id: T3.slice(4), status: 'running' };
  const character: Task = { ...t1, id: 'task:character-run-77a2', job_id: null, task_id: 'character-run-77a2', target: 'character', run_id: 'run-77a2' };
  const coding: Task = { ...t1, id: 'task:t-c07a', job_id: null, task_id: 't-c07a', target: 'codex', source: 'code', run_id: 'run-5b20', generation: 2 };

  it('cancels by id prefix: a job, a character ledger row, else the run', async () => {
    const spy = serve();
    const toast = vi.mocked(pushToast);
    await stopTask(job);
    await stopTask(character);
    await stopTask(coding);
    expect(spy.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
      ['POST', `/agent/jobs/${T3.slice(4)}/cancel`, {}],
      ['POST', '/tasks/character-run-77a2/cancel', {}],
      ['POST', '/agent/runs/run-5b20/cancel', { generation: 2 }],
    ]);
    expect(toast.mock.calls.map((c) => c[0])).toEqual([`已停止「${t1.title}」`, `已停止「${t1.title}」`, `已停止「${t1.title}」`]);
  });

  it('a job waiting for review answers cancelled:false: it says so instead of 已停止', async () => {
    serve();
    await stopTask(t1);
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['当前任务待复核，无法停止']);
  });

  it('a failure says a short Chinese reason, never the backend detail', async () => {
    const toast = vi.mocked(pushToast);
    const spy = vi.spyOn(getBridge().agentd, 'request');
    spy.mockResolvedValueOnce({ status: 0, body: null, error: { code: 'offline', detail: 'connection refused by host' } });
    await stopTask(job);
    spy.mockResolvedValueOnce({ status: 404, body: { error: 'unknown_character_task' }, error: { code: 'unknown_character_task', detail: 'unknown_character_task' } });
    await stopTask(character);
    expect(toast.mock.calls.map((c) => c[0])).toEqual(['停止失败：后台服务未运行', '停止失败：该记录已不存在，请刷新后查看']);
  });

  it('a failed stop offers 重试, which asks to stop the same task again', async () => {
    const spy = serve();
    spy.mockResolvedValueOnce({ status: 0, body: null, error: { code: 'offline', detail: 'connection refused by host' } });
    await stopTask(character);
    const [, opts] = vi.mocked(pushToast).mock.calls.at(-1)!;
    expect(opts?.action?.label).toBe('重试');
    await act(async () => opts!.action!.onClick!());
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p.endsWith('/cancel'))).toHaveLength(2));
  });
});

describe('⌘K plug-in switches save what the feature card saves', () => {
  const savedAs = (saved: Record<string, SettingValue>) => vi.spyOn(getBridge().settings, 'read').mockResolvedValue({ saved, statuses: {} });
  const saves = (result: SettingsSaveResult = { restart: 'none', notApplied: [] }) => vi.spyOn(getBridge().settings, 'save').mockResolvedValue(result);
  const search = (query: string) => fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: query } });

  it('turning AI 对话 on for a saved non-Pi kernel saves harness_bridge with it even when the runtime read fails', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      path.startsWith('/character/runtime') ? { status: 503, body: null, error: { code: 'plugin_off', detail: 'plugin_off' } } : dispatch(method, path, body),
    );
    savedAs({ kernel: 'claude', [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    const save = saves();
    mount();
    search('AI 对话');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 AI 对话/ })));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ [pluginKey('light_ai')]: true, [pluginKey('harness_bridge')]: true }));
  });

  it('while the kernel it runs on cannot be read, turning AI 对话 on is greyed and saves nothing', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      path.startsWith('/character/runtime') ? { status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off', detail: 'plugin_off' } } : dispatch(method, path, body),
    );
    savedAs({ [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    const save = saves();
    mount();
    search('AI 对话');
    const flip = await screen.findByRole('option', { name: /^开启 AI 对话/ });
    expect(flip.getAttribute('aria-disabled')).toBe('true');
    await act(async () => fireEvent.click(flip));
    expect(save).not.toHaveBeenCalled();
  });

  it('a refused save says so and offers the plug-in\'s card on 功能', async () => {
    serve();
    savedAs({ [pluginKey('voice')]: true });
    saves({ restart: 'none', notApplied: [], error: 'write_failed' });
    mount();
    search('关闭 语音');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^关闭 语音/ })));
    await waitFor(() => expect(vi.mocked(pushToast)).toHaveBeenCalled());
    const [text, opts] = vi.mocked(pushToast).mock.calls.at(-1)!;
    expect(text).toMatch(/^「语音」没有保存：.+。可以到功能页手动开关$/);
    expect(opts?.action?.label).toBe('去功能页');
    act(() => opts!.action!.onClick!());
    expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: pluginKey('voice') })}`);
    window.location.hash = '';
  });

  it('a switch the app applies by restarting the background service itself says so and offers no restart button', async () => {
    serve();
    savedAs({ [pluginKey('voice')]: true });
    saves({ restart: 'backend', notApplied: [] });
    mount();
    search('关闭 语音');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^关闭 语音/ })));
    await waitFor(() => expect(vi.mocked(pushToast)).toHaveBeenCalled());
    const [text, opts] = vi.mocked(pushToast).mock.calls.at(-1)!;
    expect(text).toBe('已关闭「语音」，后台服务将自动重启后生效');
    expect(opts?.action).toBeUndefined();
  });

  it('an off plug-in with an unmet prerequisite says it turns on with it and saves both', async () => {
    serve();
    savedAs({ [pluginKey('external_access')]: false, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    const save = saves();
    mount();
    const name = i18next.t('plugins:external_access');
    search(name);
    const flip = await screen.findByRole('option', { name: new RegExp(`^开启 ${name}.*连同.*AI 对话.*一起开启`) });
    await act(async () => fireEvent.click(flip));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ [pluginKey('external_access')]: true, [pluginKey('light_ai')]: true })));
  });

  it('while the saved settings are not read, a switch is disabled with the reason and Enter saves nothing', async () => {
    serve();
    vi.spyOn(getBridge().settings, 'read').mockReturnValue(new Promise(() => {}));
    const save = saves();
    mount();
    search('语音');
    const flip = await screen.findByRole('option', { name: /尚未读取设置/ });
    expect(flip.getAttribute('aria-disabled')).toBe('true');
    expect(flip.textContent).not.toMatch(/关闭 语音|开启 语音/);
    fireEvent.mouseEnter(flip);
    await act(async () => fireEvent.keyDown(screen.getByRole('combobox', { name: '命令' }), { key: 'Enter' }));
    expect(save).not.toHaveBeenCalled();
  });

  it('offers plug-in switches only in the requested direction in Chinese and English', async () => {
    const plugins = { ...getPlugins(), voice: false };
    const directions = (q: string) => new Set(paletteItems(q, visibleRoutes(true), undefined, {}, {}, plugins, { dev: false, saved: plugins, pi: true }, [])
      .flatMap(({ run }) => run.kind === 'plugin' ? [run.on] : []));
    try {
      expect(directions('开启')).toEqual(new Set([true]));
      expect(directions('关闭')).toEqual(new Set([false]));
      await act(() => i18next.changeLanguage('en'));
      expect(directions('enable')).toEqual(new Set([true]));
      expect(directions('disable')).toEqual(new Set([false]));
    } finally {
      await act(() => i18next.changeLanguage('zh-Hans'));
    }
  });

  describe('turning 语音 on', () => {
    afterEach(() => void (window.location.hash = ''));

    /** agentd answers `voice_slow` with `slow`; 语音 is saved off. */
    const machine = (slow: boolean) => {
      const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
      vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
        path.startsWith('/capabilities') ? { status: 200, body: { voice_slow: slow } } : dispatch(method, path, body),
      );
      savedAs({ [pluginKey('voice')]: false });
      return saves();
    };

    it('on a slow machine saves nothing and opens the 语音 card, which asks first', async () => {
      const save = machine(true);
      mount();
      search('语音');
      await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 语音/ })));
      await waitFor(() => expect(window.location.hash).toMatch(/^#\/features\?(.*&)?item=plugins\.voice(&|$)/));
      expect(save).not.toHaveBeenCalled();
    });
  });
});

describe('⌘K index reads only what each page reads', () => {
  const reads = (spy: ReturnType<typeof serve>) => spy.mock.calls.filter(([m]) => m === 'GET').map(([, p]) => p);

  it('searches 记忆 while AI 对话 is off too, since agentd serves it then', async () => {
    const spy = serve();
    setPlugins({ [pluginKey('screen_awareness')]: true, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    const index = await loadPaletteIndex();
    expect(reads(spy)).toContain('/memory');
    expect(index.facts.length).toBeGreaterThan(0);
    expect(index.missing).not.toContain('/memory');
  });

  it('does not read tasks while 派发任务与定时任务 waits for AI 对话', async () => {
    const spy = serve();
    setPlugins({ [pluginKey('personal_agent')]: true, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    await loadPaletteIndex();
    expect(reads(spy).filter((p) => p === '/agent/tasks' || p === '/tasks')).toEqual([]);
  });

  it('reads 对话 again once harness_bridge turns on while AI 对话 stays off', async () => {
    const spy = serve();
    // 派发任务 off: its key part does not follow harness_bridge.
    const all = (on: boolean) => ({ ...Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), true])), [pluginKey('personal_agent')]: false, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: on });
    setPlugins(all(false));
    const { result } = renderHook(() => usePaletteIndex(), { wrapper: ({ children }) => <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider> });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(reads(spy)).not.toContain('/conversations');
    act(() => setPlugins(all(true)));
    await waitFor(() => expect(reads(spy)).toContain('/conversations'));
  });

  it('offers only her own coding sessions, which the tasks page can open', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const other = WIRE_SESSIONS.find((s) => !s.own)!;
    const own = { ...WIRE_SESSIONS.find((s) => s.own)!, task_id: null };
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/sessions' ? { status: 200, body: { sessions: [other, own] } } : dispatch(method, path, body),
    );
    setPlugins({ [pluginKey('coding_sessions')]: true });
    const index = await loadPaletteIndex();
    expect(index.tasks.map((t) => t.id)).toEqual([own.session_id]);
  });

  it('on the dance pane the top bar marks 舞蹈 as where the user is, not 角色', () => {
    window.location.hash = '#/character?pane=mmd';
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CommandBar routes={visibleRoutes(false)} activeId="character" title="角色" tabsRef={() => {}} rightRef={() => {}} actionRef={() => {}} onSearch={() => {}} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '角色' }));
    expect(screen.getByRole('menuitem', { current: true }).textContent).toContain('舞蹈');
    window.location.hash = '';
  });
});

describe('⌘K keys and reads', () => {
  it('Enter that commits an IME candidate runs nothing', async () => {
    serve();
    const onClose = vi.fn();
    mount(onClose);
    const input = screen.getByRole('combobox', { name: '命令' });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter', isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('重新运行首次设置 lands on its row in 设置 › 关于 and starts nothing itself', async () => {
    serve();
    const action = vi.spyOn(getBridge().app, 'action').mockResolvedValue();
    const onClose = vi.fn();
    mount(onClose);
    fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '首次设置' } });
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^重新运行首次设置/ })));
    expect(onClose).toHaveBeenCalled();
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'about', item: 'onb' })}`);
    expect(action).not.toHaveBeenCalled();
    window.location.hash = '';
  });

  it('with focus on a row, Tab goes back to the input and Esc closes it', async () => {
    serve();
    const onClose = vi.fn();
    mount(onClose);
    const input = screen.getByRole('combobox', { name: '命令' });
    const row = screen.getAllByRole('option')[0]!;
    row.focus();
    expect(fireEvent.keyDown(row, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(input);
    row.focus();
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('重新检测 AI 引擎 lands on the kernel row and says it is checking before the rescan answers', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => (path.startsWith('/character/runtime?refresh=1') ? new Promise(() => {}) : dispatch(method, path, body)));
    mount();
    fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '重新检测 AI 引擎' } });
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^重新检测 AI 引擎/ })));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['正在重新检测 AI 引擎…']);
    window.location.hash = '';
  });

  it('a failed 免打扰 says what to do and offers to try again', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      method === 'PUT' && path === '/observation/quiet' ? { status: 0, body: null, error: { code: 'offline', detail: 'connection refused' } } : dispatch(method, path, body),
    );
    mount();
    fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '免打扰' } });
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^免打扰 30 分钟/ })));
    await waitFor(() => expect(vi.mocked(pushToast)).toHaveBeenCalled());
    const [text, opts] = vi.mocked(pushToast).mock.calls.at(-1)!;
    expect(text).toBe('没能进入免打扰：后台服务未运行。可以稍后重试');
    expect(opts?.action?.label).toBe('重试');
    await act(async () => opts!.action!.onClick!());
    expect(spy.mock.calls.filter(([m, p]) => m === 'PUT' && p === '/observation/quiet')).toHaveLength(2);
  });

  it('停止语音输出 is greyed while 语音 is off', () => {
    const plugins = { ...getPlugins(), voice: false };
    const row = paletteItems('停止语音', visibleRoutes(true), undefined, {}, {}, plugins, { dev: false, saved: plugins, pi: true }, []).find((i) => i.key === 'stop-speech')!;
    expect(row.run.kind).toBe('off');
  });

  it('finds 公告 by its Japanese words', async () => {
    try {
      await act(() => i18next.changeLanguage('ja'));
      const keys = (q: string) => paletteItems(q, visibleRoutes(true), undefined, {}, {}, getPlugins(), { dev: false, saved: null, pi: true }, []).map((i) => i.key);
      expect(keys('ヘルプ')).toContain('codex-open');
      expect(keys('マニュアル')).toContain('codex-open');
    } finally {
      await act(() => i18next.changeLanguage('zh-Hans'));
    }
  });
});

describe('⌘K with a query: what it found, then 直接做', () => {
  const search = (query: string) => fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: query } });
  const option = (name: RegExp) => screen.findByRole('option', { name });

  it('问角色 sends the query to her current topic and opens 对话; ⌘↩ does it from any row', async () => {
    const spy = serve();
    const onClose = vi.fn();
    mount(onClose);
    search('周报');
    await option(/^整理本周提交周报/);
    await act(async () => fireEvent.keyDown(screen.getByRole('combobox', { name: '命令' }), { key: 'Enter', metaKey: true }));
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/say').map((c) => c[2])).toEqual([{ text: '周报' }]));
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(location.hash).toMatch(/^#\/chat/));
  });

  it('派一个任务 submits the query as a background job and offers to open it', async () => {
    const spy = serve();
    mount();
    search('周报');
    await act(async () => fireEvent.click(await option(/^派一个任务：周报/)));
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/agent/jobs').map((c) => c[2])).toEqual([{ title: '周报', text: '周报' }]));
    const [text, opts] = vi.mocked(pushToast).mock.calls.at(-1)!;
    expect(text).toBe('已派出任务「周报」');
    expect(opts?.action?.label).toBe('查看');
  });

  // A dropped connection reads offline even after agentd took the request, so a retry must not make it a second one.
  const firstSendOffline = () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const failed = new Set<string>();
    return vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      if (method !== 'POST' || failed.has(path) || !['/say', '/agent/jobs'].includes(path)) return dispatch(method, path, body, headers);
      failed.add(path);
      return { status: 0, body: null, error: { code: 'offline', detail: 'connection reset by host' } };
    });
  };

  it('a failed 问角色 offers 重试, which sends the same query again under the same Idempotency-Key', async () => {
    const spy = firstSendOffline();
    mount();
    search('周报');
    await act(async () => fireEvent.click(await option(/^问.+：周报/)));
    await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[1]?.action?.label).toBe('重试'));
    await act(async () => vi.mocked(pushToast).mock.calls.at(-1)![1]!.action!.onClick!());
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/say')).toHaveLength(2));
    const keys = spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/say').map((c) => c[3]?.['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  // agentd replays any answer below 500 under its key, so a 重试 after a refusal must ask again under a new one.
  it('问角色 refused while she switches offers 重试 under a new Idempotency-Key', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    let refused = false;
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      if (method !== 'POST' || path !== '/say' || refused) return dispatch(method, path, body, headers);
      refused = true;
      return { status: 409, body: { error: 'switching' }, error: { code: 'switching', detail: 'switching' } };
    });
    mount();
    search('周报');
    await act(async () => fireEvent.click(await option(/^问.+：周报/)));
    await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[1]?.action?.label).toBe('重试'));
    await act(async () => vi.mocked(pushToast).mock.calls.at(-1)![1]!.action!.onClick!());
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/say')).toHaveLength(2));
    const keys = spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/say').map((c) => c[3]?.['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('派一个任务 that lost its connection offers no 重试: it may have been sent, and the notice opens 任务 to look', async () => {
    const spy = firstSendOffline();
    location.hash = '';
    mount();
    search('周报');
    await act(async () => fireEvent.click(await option(/^派一个任务：周报/)));
    await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[0]).toBe('任务「周报」可能已经发出，只是和后台服务的连接中断了；请先到「任务」页查看；如果没有，再派一次'));
    const opts = vi.mocked(pushToast).mock.calls.at(-1)![1]!;
    expect(opts.action?.label).toBe('去任务页查看');
    await act(async () => opts.action!.onClick!());
    await waitFor(() => expect(location.hash).toMatch(/^#\/tasks/));
    expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/agent/jobs')).toHaveLength(1);
  });

  it('派一个任务 done again after its connection was lost sends the same Idempotency-Key, and a new one once agentd took it', async () => {
    const spy = firstSendOffline();
    mount();
    search('周报');
    const keys = () => spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/agent/jobs').map((c) => c[3]?.['Idempotency-Key']);
    for (let sent = 1; sent <= 3; sent++) {
      await act(async () => fireEvent.click(await option(/^派一个任务：周报/)));
      await waitFor(() => expect(keys()).toHaveLength(sent));
    }
    expect(keys()[0]).toBeTruthy();
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).toBeTruthy();
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it('派一个任务 that agentd answered with a failure offers 重试, which sends it again', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    let failed = false;
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      if (method !== 'POST' || path !== '/agent/jobs' || failed) return dispatch(method, path, body, headers);
      failed = true;
      return { status: 500, body: { error: 'internal' }, error: { code: 'internal', detail: 'internal' } };
    });
    mount();
    search('周报');
    await act(async () => fireEvent.click(await option(/^派一个任务：周报/)));
    await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[1]?.action?.label).toBe('重试'));
    await act(async () => vi.mocked(pushToast).mock.calls.at(-1)![1]!.action!.onClick!());
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/agent/jobs')).toHaveLength(2));
    await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[0]).toBe('已派出任务「周报」'));
  });

  it('a timed-out 问角色 or 派一个任务 offers no 重试: it may have been sent, and the notice opens the page to look', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    // agentd took the request but did not answer in time.
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      method === 'POST' && ['/say', '/agent/jobs'].includes(path)
        ? { status: 0, body: null, error: { code: 'timeout', detail: 'agentd did not answer in time' } }
        : dispatch(method, path, body));
    const cases = [
      [/^问.+：周报/, '/say', '你说的「周报」可能已经发出，只是后台服务没有及时回应；请先到「对话」页查看；如果没有，再发一次', '去对话页查看', /^#\/chat/],
      [/^派一个任务：周报/, '/agent/jobs', '任务「周报」可能已经发出，只是后台服务没有及时回应；请先到「任务」页查看；如果没有，再派一次', '去任务页查看', /^#\/tasks/],
    ] as const;
    for (const [name, path, text, look, hash] of cases) {
      cleanup();
      location.hash = '';
      mount();
      search('周报');
      await act(async () => fireEvent.click(await option(name)));
      await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === path)).toHaveLength(1));
      await waitFor(() => expect(vi.mocked(pushToast).mock.calls.at(-1)?.[0]).toBe(text));
      const opts = vi.mocked(pushToast).mock.calls.at(-1)![1]!;
      expect(opts.action?.label).toBe(look);
      await act(async () => opts.action!.onClick!());
      await waitFor(() => expect(location.hash).toMatch(hash));
      expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === path)).toHaveLength(1);
    }
  });

  it('派一个任务 with a long query sends a short title and the whole text', async () => {
    const spy = serve();
    mount();
    const long = '把这份周报整理成表格'.repeat(30);
    search(long);
    await act(async () => fireEvent.click(await option(/^派一个任务：/)));
    await waitFor(() => expect(spy.mock.calls.some(([m, p]) => m === 'POST' && p === '/agent/jobs')).toBe(true));
    const body = spy.mock.calls.find(([m, p]) => m === 'POST' && p === '/agent/jobs')![2] as { title: string; text: string };
    expect(body.text).toBe(long);
    expect([...body.title].length).toBeLessThanOrEqual(200);
  });

  it('直接做 rows wait behind the switch that is off, and say which', async () => {
    serve();
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'personal_agent'])));
    mount();
    search('周报');
    expect((await option(/^派一个任务：周报/)).getAttribute('aria-disabled')).toBe('true');
  });
});
