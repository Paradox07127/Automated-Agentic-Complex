import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { loadPaletteIndex, paletteItems } from '../../src/shell/CmdPalette.data';
import { look as runLook, resetDesktopOff } from '../../src/shell/desktopOps';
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
  it('a refused look says agentd\'s reason in Chinese', async () => {
    serve();
    vi.spyOn(getBridge().app, 'look').mockRejectedValueOnce({ code: 'blocked', detail: 'secure_input' }).mockRejectedValueOnce({ code: 'failed', detail: 'POST /look status 409 paused' });
    await runLook();
    await runLook();
    expect(vi.mocked(pushToast).mock.calls.map((c) => c[0])).toEqual(['屏幕识读未完成：当前处于安全输入状态', '屏幕识读未完成：屏幕观察已暂停']);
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


  it('a word for turning off finds the 关闭 switches and none of the 开启 ones, in Chinese and English', async () => {
    const plugins = { ...getPlugins(), voice: false, dance: false };
    const flips = (q: string) => paletteItems(q, visibleRoutes(true), undefined, {}, {}, plugins, { saved: plugins }).filter((i) => i.key.startsWith('flip-')).map((i) => i.label);
    const zh = flips('关闭');
    expect(zh.length).toBeGreaterThan(0);
    expect(zh.filter((l) => !l.startsWith('关闭 '))).toEqual([]);
    expect(flips('开启').filter((l) => !l.startsWith('开启 '))).toEqual([]);
    await act(() => i18next.changeLanguage('en'));
    try {
      const off = flips('disable');
      expect(off.length).toBeGreaterThan(0);
      expect(off.filter((l) => !l.startsWith('Turn Off '))).toEqual([]);
      expect(flips('enable')).toEqual(expect.arrayContaining(['Turn On Voice']));
      expect(flips('enable').filter((l) => !l.startsWith('Turn On '))).toEqual([]);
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

  it('on the dance pane the top bar marks 舞蹈 as where the user is, not 角色', () => {
    window.location.hash = '#/character?pane=mmd';
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CommandBar routes={visibleRoutes(false)} activeId="character" title="角色" tabsRef={() => {}} rightRef={() => {}} actionRef={() => {}} onSearch={() => {}} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '角色' }));
    const item = (name: string) => within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.querySelector('span:not([aria-hidden])')?.textContent === name)!;
    expect(item('舞蹈').getAttribute('aria-current')).toBe('true');
    expect(item('角色').hasAttribute('aria-current')).toBe(false);
  });

  it('the top bar\'s search row names what ⌘K searches, and no settings', () => {
    serve();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CommandBar routes={visibleRoutes(false)} activeId="overview" title="每日简报" tabsRef={() => {}} rightRef={() => {}} actionRef={() => {}} onSearch={() => {}} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '每日简报' }));
    const row = within(screen.getByRole('menu')).getAllByRole('menuitem').find((i) => i.querySelector('span:not([aria-hidden])')?.textContent === '搜索全部')!;
    expect(row.textContent).toMatch(/页面.*功能.*任务.*记忆.*操作/);
    expect(row.textContent).not.toContain('设置');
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

  it('直接做 rows wait behind the switch that is off, and say which', async () => {
    serve();
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'personal_agent'])));
    mount();
    search('周报');
    expect((await option(/^派一个任务：周报/)).getAttribute('aria-disabled')).toBe('true');
  });
});
