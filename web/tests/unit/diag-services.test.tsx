// 总览 stands for every process, service and feature, reads nothing of a feature that is off, and links land on their row.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { SERVICE_IDS, type ServiceId } from '../../../protocol/ui-bridge/shell.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import type { AgenticComplexBridge, RuntimeSnapshot } from '../../src/bridge/protocol';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';

/** The fake shell, with these services in these states; `change` edits the rest of the bridge. */
async function install(services: Partial<Record<ServiceId, Partial<RuntimeSnapshot['services'][ServiceId]>>> = {}, change: (b: AgenticComplexBridge) => Partial<AgenticComplexBridge> = () => ({})) {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const snap = await fake.app.runtime();
  const helper = { state: 'running' as const, pid: 77, backoff: null, reason: null, code: null, detail: null };
  const runtime = {
    ...snap,
    processes: { ...snap.processes, helper },
    services: Object.fromEntries(SERVICE_IDS.map((id) => [id, { ...snap.services[id], ...services[id] }])) as RuntimeSnapshot['services'],
  };
  const bridge = { ...fake, app: { ...fake.app, runtime: async () => runtime, onRuntime: (cb: (s: RuntimeSnapshot) => void) => (cb(runtime), () => {}) } };
  window.agenticComplex = { ...bridge, ...change(bridge) };
  return vi.spyOn(window.agenticComplex.agentd, 'request');
}
const URL_DOWN = { mode: 'url', reachable: false } as const;
const URL_UP = { mode: 'url', reachable: true } as const;
const LOCAL = { mode: 'local', state: { kind: 'running' }, pid: 900 } as const;

const mount = (search = '') => mountPage(DiagPage, `/?still=1${search}`, { page: 'diag' });
const row = (id: string) => document.querySelector<HTMLElement>(`[data-row="${id}"]`);
const found = (id: string) => waitFor(() => row(id) ?? Promise.reject(new Error(`no row ${id}`)));
const tab = () => screen.getAllByRole('tab').find((x) => x.getAttribute('aria-selected') === 'true')?.textContent;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  pluginsOn();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  setDevMode(true);
  delete window.agenticComplex;
  localStorage.clear();
  vi.useRealTimers();
});

describe('what 总览 stands for', () => {
  it('has a row for every process, service and feature that is on, and names each once', async () => {
    await install(Object.fromEntries(SERVICE_IDS.map((id) => [id, LOCAL])), (b) => ({
      app: { ...b.app, info: async () => ({ ...await b.app.info(), build: '' }) },
    }));
    mount();
    await found('agentd');
    await waitFor(() => expect(row('shell')?.textContent).toContain('开发版'));
    const names = [...document.querySelectorAll('[data-row]')].map((x) => x.querySelector('b')!.textContent);
    expect(names.slice(0, 10)).toEqual(['后台服务', 'AI 引擎', '模型服务', '语音', 'GPT-SoVITS 接口', 'OpenAI 兼容接口', 'Breeze 服务', '角色画面', '应用界面', '系统助手']);
    expect(names.slice(10).sort()).toEqual(['派发任务与定时任务', '电脑操作', '射流无人机', '衣装互动', '屏幕识读', '屏幕感知', '实时桌面协作', '一起看', '每日简报', '智能体会话', '外部智能体接入', '动作生成', '视频动捕', '舞蹈', '和角色打牌', '游戏日常'].sort());
    expect(screen.queryByRole('group', { name: '未开启' })).toBeNull();
  });

  it('packs the features that are off into 未开启, each leading to its card, and reads nothing of theirs', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [`plugins.${p.id}`, false])));
    const request = await install({ motion: { mode: 'app' }, mocap: URL_UP });
    mount();
    const off = await screen.findByRole('group', { name: '未开启' });
    expect(within(off).getAllByRole('button')).toHaveLength(PLUGINS.length);
    for (const id of ['runtime', 'voice', 'dance', 'motion_capture']) expect(row(id)).toBeNull();
    await act(async () => {});
    fireEvent.click(screen.getByRole('tab', { name: '发言与用量' }));
    await act(async () => {});
    const read = request.mock.calls.map(([, path]) => path);
    expect(read.filter((p) => /^\/(motion|mocap|live|character\/runtime|proactive|voice)/.test(p))).toEqual([]);
  });

  it.each<[ServiceId, string]>([['motion', 'motion_generation'], ['mocap', 'motion_capture'], ['llm', 'llm'], ['tts_api', 'voice'], ['tts_openai', 'voice'], ['tts_breeze', 'voice']])(
    'a %s at an address that does not answer turns its row red and says so', async (id, on) => {
      await install({ [id]: URL_DOWN });
      mount(`&item=${id}`);
      expect((await found(on)).dataset.tone).toBe('failed');
      expect(row(on)!.textContent).toContain('无法连接');
      expect(row(on)!.textContent).toContain('连不上设置里填的地址');
    });

  it('a service at an address that answers reads 已连接, and the built-in capture engine is not started to ask it', async () => {
    const request = await install({ motion: URL_UP, mocap: { mode: 'app' } });
    mount();
    expect((await found('motion_generation')).textContent).toContain('已连接');
    expect(row('motion_capture')!.textContent).toContain('已开启');
    expect(request.mock.calls.some(([, path]) => path === '/mocap/health')).toBe(false);
  });

  it('a permission a feature cannot work without is 需要处理, named on its plate with the way to give it', async () => {
    await install({}, (b) => ({ permissions: { ...b.permissions, status: async () => ({ screenRecording: 'denied', accessibility: 'granted', microphone: 'granted' }) } }));
    mount('&item=computer_use');
    expect((await found('computer_use')).textContent).toContain('需要处理');
    expect(row('computer_use')!.textContent).toContain('屏幕录制');
    expect(within(row('computer_use')!).getByRole('button', { name: '前往设置' })).toBeTruthy();
    expect(row('dance')!.textContent).toContain('已开启');
  });
});

describe('where links land', () => {
  it.each([['agentd', 'agentd'], ['avatar', 'avatar'], ['voice', 'voice'], ['mocap', 'motion_capture'], ['tts_openai', 'voice'], ['daily_brief', 'daily_brief']])('item=%s picks its row', async (item, on) => {
    await install();
    mount(`&item=${item}`);
    await found(on);
    expect([...document.querySelectorAll<HTMLElement>('[data-hl]')].map((x) => x.dataset.row)).toEqual([on]);
    // The shell's landing mark looks for the address's own word.
    expect(row(on)!.dataset.navTarget).toBe(`proc-${item}`);
  });

  it('item=usage opens 发言与用量, turn= opens 错误 with that record open', async () => {
    await install({}, (b) => ({ logs: { ...b.logs, errors: async () => ({ records: [error({ at: NOW - 1000 }), error({ code: 'quota_exhausted', turn_id: 'turn-9', detail: 'HTTP 429' })] }) } }));
    mount('&item=usage');
    await waitFor(() => expect(tab()).toBe('发言与用量'));
    cleanup();
    mount('&turn=turn-9');
    await waitFor(() => expect(tab()).toBe('错误'));
    const record = await waitFor(() => document.querySelector<HTMLElement>('[data-nav-target="error-turn-9"]') ?? Promise.reject(new Error('no record')));
    expect(record.textContent).toContain('HTTP 429');
  });
});

const error = (more: Partial<ErrorRecordRow> = {}): ErrorRecordRow =>
  ({ source: 'agentd', at: NOW - 5000, component: 'agentd', code: 'internal_error', message: 'm', detail: null, turn_id: null, trace_id: null, req: null, count: 1, ...more });
const withErrors = (...records: ErrorRecordRow[]) => install({}, (b) => ({ logs: { ...b.logs, errors: async () => ({ records }) } }));

describe('错误', () => {
  it.each<[string, Partial<ErrorRecordRow>, string]>([
    ['a voice that failed', { code: 'speech_failed' }, 'voice'],
    ['a key the model service refused', { code: 'credentials_rejected', component: 'provider' }, 'runtime'],
    ['a capture route', { code: 'http_5xx', req: 'POST /mocap/capture' }, 'motion_capture'],
    ['a route two features share', { code: 'internal_error', req: 'GET /motions/library' }, 'agentd'],
    ['a dance op', { source: 'shell', component: 'bridge', code: 'op_failed', req: 'mmd.import' }, 'dance'],
    ['the renderer', { source: 'shell', component: 'host', code: 'host_exit' }, 'avatar'],
    ['a page', { source: 'shell', component: 'page', code: 'page_exception' }, 'shell'],
    ['a missing grant', { source: 'shell', component: 'helper', code: 'permission_denied' }, 'helper'],
  ])('files %s under its service', async (_, record, on) => {
    await withErrors(error(record));
    mount('&tab=errors');
    await waitFor(() => expect([...document.querySelectorAll<HTMLElement>('[data-errors]')].map((x) => x.dataset.errors)).toEqual([on]));
  });

  it('marks its tab only for failures of the last 24 hours', async () => {
    await withErrors(error({ at: NOW - 25 * 3_600_000 }), error({ code: 'superseded' }));
    mount();
    await found('agentd');
    expect(screen.queryByRole('img', { name: /近 24 小时/ })).toBeNull();
    cleanup();
    await withErrors(error({ count: 2 }));
    mount();
    expect(await screen.findByRole('img', { name: '近 24 小时有 2 个错误' })).toBeTruthy();
  });
});

it('covers every plug-in: each is a row when on or a name in 未开启 when off', async () => {
  for (const id of PLUGINS.map((p) => p.id) as PluginId[]) {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [`plugins.${p.id}`, p.id !== id])));
    await install();
    mount();
    await found('agentd');
    expect([...document.querySelectorAll<HTMLElement>('[data-off]')].map((x) => x.dataset.off)).toEqual([id]);
    cleanup();
  }
});
