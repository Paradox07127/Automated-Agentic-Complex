// Shell: ⌘K actions without an agentd route, stop by task id prefix, short Chinese failures, facts in agentd's shape.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { createQueryClient } from '../../src/data/queryClient';
import type { Task } from '../../src/domain';
import { mockRoutes } from '../../src/mock';
import { pick, TASKS, WIRE_FACTS } from '../../src/mock/fixtures';
import { C1, T1, T3 } from '../../src/mock/fixtures/ids';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { toast as pushToast } from '../../src/shell/toast';
import { CmdPalette, stopTask } from '../../src/shell/CmdPalette';
import { CommandBar } from '../../src/shell/CommandBar';
import { loadPaletteIndex, paletteItems } from '../../src/shell/CmdPalette.data';
import { look as runLook, openQuickInput as runQuickInput, resetDesktopOff } from '../../src/shell/desktopOps';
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
  resetDesktopOff();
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
  it('屏幕识读 and 快速输入 run app.look / app.openQuickInput and say how it went', async () => {
    const spy = serve();
    const look = vi.spyOn(getBridge().app, 'look');
    const quick = vi.spyOn(getBridge().app, 'openQuickInput');
    const onClose = vi.fn();
    for (const name of ['屏幕识读', '快速输入']) {
      const ui = mount(onClose);
      const option = within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(name) });
      expect(option.getAttribute('aria-disabled')).toBeNull();
      await act(async () => fireEvent.click(option));
      ui.unmount();
    }
    expect(look).toHaveBeenCalledTimes(1);
    expect(quick).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.filter(([m]) => m !== 'GET')).toEqual([]);
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['正在识读前台窗口', '已打开快速输入']);
  });

  it('a refused look says agentd\'s reason in Chinese', async () => {
    serve();
    vi.spyOn(getBridge().app, 'look').mockRejectedValueOnce({ code: 'blocked', detail: 'secure_input' }).mockRejectedValueOnce({ code: 'failed', detail: 'POST /look status 409 paused' });
    await runLook();
    await runLook();
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['屏幕识读未完成：当前处于安全输入状态', '屏幕识读未完成：屏幕观察已暂停']);
  });

  it('a shell without the op turns the entry off with one reason line', async () => {
    serve();
    vi.spyOn(getBridge().app, 'openQuickInput').mockRejectedValueOnce({ code: 'not_implemented', detail: 'app.openQuickInput' });
    await runQuickInput();
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['当前平台或版本暂不支持此功能']);
    const onClose = vi.fn();
    mount(onClose);
    const option = within(screen.getByRole('listbox')).getByRole('option', { name: /快速输入/ });
    expect(option.getAttribute('aria-disabled')).toBe('true');
    expect(option.textContent).toContain('当前平台或版本暂不支持此功能');
    await act(async () => fireEvent.click(option));
    expect(onClose).not.toHaveBeenCalled();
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

  it('cancelled:false for a job in any other state does not claim it waits for review', async () => {
    const spy = vi.spyOn(getBridge().agentd, 'request');
    spy.mockResolvedValueOnce({ status: 202, body: { job_id: T3.slice(4), cancelled: false } });
    await stopTask({ ...job, status: 'failed' });
    spy.mockResolvedValueOnce({ status: 202, body: { job_id: T3.slice(4), cancelled: false } });
    await stopTask(job);
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['该任务已结束，无需停止', '后台服务未能停止该任务：任务状态已变更，请刷新查看']);
  });

  it('offers stop only where agentd has a cancel route', () => {
    const none: Task = { ...coding, run_id: null };
    const index = { tasks: [job, character, coding, none].map((t, i) => ({ ...t, id: `${t.id}${i}` as Task['id'], status: 'running' as const })), deliveries: [], facts: [], conversations: [], missing: [] };
    const stops = paletteItems('停止', visibleRoutes(true), index).filter((i) => i.run.kind === 'stop');
    expect(stops).toHaveLength(3);
  });

  it('does not offer stop for a job waiting for review, which jobs.py would not cancel', () => {
    const review = { ...job, status: 'needs_review' as const };
    const index = { tasks: [review, { ...character, status: 'needs_review' as const }], deliveries: [], facts: [], conversations: [], missing: [] };
    const stops = paletteItems('停止', visibleRoutes(true), index).filter((i) => i.run.kind === 'stop');
    expect(stops.map((i) => i.key)).toEqual([`stop-${character.id}`]);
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
});

describe('⌘K search index', () => {
  it('reads GET /memory in agentd shape through fromFact', async () => {
    serve();
    const index = await loadPaletteIndex();
    expect(index.facts.map((f) => f.id)).toEqual(WIRE_FACTS.map((f) => f.fact_id));
    const first = WIRE_FACTS[0]!;
    const hit = paletteItems(first.text.slice(0, 4), visibleRoutes(true), index).find((i) => i.hint === '记忆');
    expect(hit?.run).toEqual({ kind: 'nav', target: { page: 'memory', view: 'about', sel: first.fact_id } });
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

  it('an off plug-in with an unmet prerequisite says it turns on with it and saves both', async () => {
    serve();
    savedAs({ [pluginKey('daily_brief')]: false, [pluginKey('screen_awareness')]: false });
    const save = saves();
    mount();
    search('每日简报');
    const flip = await screen.findByRole('option', { name: /^开启 每日简报.*连同屏幕感知一起开启/ });
    await act(async () => fireEvent.click(flip));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ [pluginKey('daily_brief')]: true, [pluginKey('screen_awareness')]: true }));
  });

  it('turning 每日简报 on writes the daily report on in agentd after the switch is saved, with no settings page mounted', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const calls: string[] = [];
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path === '/observation/briefs/settings') {
        calls.push(`${method} brief ${JSON.stringify(body ?? null)}`);
        if (method === 'GET') return { status: 200, body: { enabled: true, daily: false, weekly: true, minute: 540, timezone: 'UTC' } };
      }
      return dispatch(method, path, body);
    });
    savedAs({ [pluginKey('daily_brief')]: false, [pluginKey('screen_awareness')]: true });
    vi.spyOn(getBridge().settings, 'save').mockImplementation(async (changes) => {
      calls.push(`save ${JSON.stringify(changes)}`);
      return { restart: 'none', notApplied: [] };
    });
    mount();
    search('每日简报');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 每日简报/ })));
    await waitFor(() => expect(calls.filter((c) => c.startsWith('POST brief'))).toEqual(['POST brief {"daily":true}']));
    expect(calls.indexOf(`save ${JSON.stringify({ [pluginKey('daily_brief')]: true })}`)).toBeLessThan(calls.indexOf('POST brief {"daily":true}'));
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

  it('a save the host restarts agentd for offers no second restart', async () => {
    serve();
    savedAs({ [pluginKey('daily_brief')]: false, [pluginKey('screen_awareness')]: true });
    saves({ restart: 'backend', notApplied: [] });
    mount();
    search('每日简报');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 每日简报/ })));
    await waitFor(() => expect(pushToast).toHaveBeenCalled());
    const [msg, opts] = vi.mocked(pushToast).mock.calls[0]!;
    expect(msg).toMatch(/^已开启「每日简报」/);
    expect(opts?.action).toBeUndefined();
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

    it('on a machine fast enough saves it at once', async () => {
      const save = machine(false);
      mount();
      search('语音');
      await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 语音/ })));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ [pluginKey('voice')]: true }));
      expect(window.location.hash).toBe('');
    });
  });

  it('a refused save says the shell refused it, not the shell\'s raw error', async () => {
    serve();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    savedAs({ [pluginKey('daily_brief')]: false, [pluginKey('screen_awareness')]: true });
    saves({ restart: 'none', notApplied: [], error: 'x' });
    mount();
    search('每日简报');
    await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^开启 每日简报/ })));
    await waitFor(() => expect(pushToast).toHaveBeenCalled());
    const [msg, opts] = vi.mocked(pushToast).mock.calls[0]!;
    expect(msg).toBe('「每日简报」未能保存：桌面端没有接受这次修改');
    expect(opts).toEqual({ severity: 'danger' });
  });
});

describe('⌘K index reads only what each page reads', () => {
  const reads = (spy: ReturnType<typeof serve>) => spy.mock.calls.filter(([m]) => m === 'GET').map(([, p]) => p);

  it('does not read 记忆 while AI 对话 is off, so it does not list it as missing', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/memory' ? { status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off', detail: 'plugin_off' } } : dispatch(method, path, body),
    );
    setPlugins({ [pluginKey('screen_awareness')]: true, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    const index = await loadPaletteIndex();
    expect(reads(spy)).not.toContain('/memory');
    expect(index.missing).not.toContain('/memory');
  });

  it('does not read tasks while 派发任务与定时任务 waits for AI 对话', async () => {
    const spy = serve();
    setPlugins({ [pluginKey('personal_agent')]: true, [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    await loadPaletteIndex();
    expect(reads(spy).filter((p) => p === '/agent/tasks' || p === '/tasks')).toEqual([]);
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

  it('a sessions read that fails is named as the 智能体会话 plug-in in the missing line', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/sessions' ? { status: 500, body: null, error: { code: 'internal', detail: 'internal' } } : dispatch(method, path, body),
    );
    setPlugins({ [pluginKey('coding_sessions')]: true });
    mount();
    fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '周报' } });
    expect((await screen.findByText(/^部分数据源暂未加载/)).textContent).toBe('部分数据源暂未加载（智能体会话），相应分类未纳入搜索');
  });
});

describe('舞蹈 while its plug-in is off', () => {
  afterEach(() => void (window.location.hash = ''));

  const danceRow = () => within(screen.getByRole('listbox')).getAllByRole('option').find((o) => o.textContent?.startsWith('舞蹈'))!;
  const barDance = () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CommandBar routes={visibleRoutes(false)} activeId="overview" title="每日简报" tabsRef={() => {}} rightRef={() => {}} actionRef={() => {}} onSearch={() => {}} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '每日简报' }));
    return within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.querySelector('span:not([aria-hidden])')?.textContent === '舞蹈')!;
  };

  it('the palette closes its place with the reason; the top bar marks its entry off and still opens the pane', () => {
    setPlugins({ [pluginKey('dance')]: false });
    serve();
    mount();
    const row = danceRow();
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.textContent).toContain('已关闭：请在「功能」开启「舞蹈」');
    cleanup();
    const item = barDance();
    // The reason is the entry's visible description line, so it is not read a second time.
    expect(item.textContent).toContain('已关闭：请在「功能」开启「舞蹈」');
    expect(item.getAttribute('aria-description')).toBeNull();
    fireEvent.click(item);
    expect(window.location.hash).toMatch(/^#\/character\?(.*&)?pane=mmd/);
  });

  it('with dance on both open as they do for any page', () => {
    serve();
    mount();
    const row = danceRow();
    expect(row.getAttribute('aria-disabled')).toBeNull();
    cleanup();
    expect(barDance().hasAttribute('aria-description')).toBe(false);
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

  it('重新检测内核 says the kernel is not ready, with the reason, when agentd answers ready:false', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
      const res = await dispatch(method, path, body);
      return path.startsWith('/character/runtime') && method === 'GET' ? { ...res, body: { ...(res.body as object), ready: false, error: 'missing_api_key' } } : res;
    });
    mount();
    const input = screen.getByRole('combobox', { name: '命令' });
    fireEvent.change(input, { target: { value: '重新检测' } });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await waitFor(() => expect(pushToast).toHaveBeenCalled());
    const [msg, opts] = vi.mocked(pushToast).mock.calls[0]!;
    expect(msg).toMatch(/尚未就绪 │ 尚未保存该服务的 API Key$/);
    expect(opts).toEqual({ severity: 'warning' });
  });

  it('reads the index again after 派发任务与定时任务 flips', async () => {
    const spy = serve();
    const qc = createQueryClient();
    const open = () =>
      render(
        <QueryClientProvider client={qc}>
          <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
        </QueryClientProvider>,
      );
    const taskReads = () => spy.mock.calls.filter(([m, p]) => m === 'GET' && p === '/agent/tasks').length;
    const ui = open();
    await waitFor(() => expect(taskReads()).toBe(1));
    ui.unmount();
    act(() => setPlugins({ [pluginKey('personal_agent')]: false }));
    open();
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'GET' && p === '/memory').length).toBe(2));
    expect(taskReads()).toBe(1);
    expect(within(screen.getByRole('listbox')).queryByRole('option', { name: /停止任务/ })).toBeNull();
  });
});

describe('⌘K with a query: what it found, then 直接做', () => {
  const search = (query: string) => fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: query } });
  const option = (name: RegExp) => screen.findByRole('option', { name });

  it('「周报」 lists the task, her topic, the facts and the delivered file under 找到 N 项, each saying what it is', async () => {
    serve();
    const items = paletteItems('周报', visibleRoutes(true), await loadPaletteIndex(), {}, {}, getPlugins());
    const found = items.filter((i) => i.group.startsWith('找到'));
    expect(found[0]?.group).toBe(`找到 ${found.length} 项`);
    expect(found.map((i) => [i.label, i.hint])).toEqual([
      ['整理本周提交周报', '任务 · 等你复核'],
      ['周报整理', '对话 · 13 条消息'],
      ['每周五下午写周报', '记忆'],
      ['周报按项目分组', '记忆 · 等你确认'],
      ['2026-W44 周报.md', '交付的文件'],
    ]);
    expect(found[1]?.run).toEqual({ kind: 'nav', target: { page: 'chat', conv: C1 } });
    expect(items.filter((i) => i.group === '直接做').map((i) => [i.label, i.hint, i.run])).toEqual([
      ['问角色：周报', '发到当前话题', { kind: 'ask', text: '周报' }],
      ['派一个任务：周报', '后台去做', { kind: 'dispatch', text: '周报' }],
    ]);
  });

  it('each found and 直接做 row leads with the game sprite of its kind: task, chat bubbles, document, the solid ask bubble', async () => {
    serve();
    const items = paletteItems('周报', visibleRoutes(true), await loadPaletteIndex(), {}, {}, getPlugins());
    expect(items.filter((i) => i.group.startsWith('找到') || i.group === '直接做').map((i) => i.icon)).toEqual(['mission', 'sns_icon', 'narrate', 'narrate', 'narrate', 'sns_emojichangeicon', 'mission']);
  });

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

  it('直接做 rows wait behind the switch that is off, and say which', async () => {
    serve();
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'personal_agent'])));
    mount();
    search('周报');
    expect((await option(/^派一个任务：周报/)).getAttribute('aria-disabled')).toBe('true');
  });
});
