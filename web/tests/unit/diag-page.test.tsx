import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { ToastHost } from '../../src/shell/toast';
import { NOW } from '../../src/mock/fixtures';
import { rowOfError } from '../../src/pages/diag/coverage';
import { DiagPage } from '../../src/pages/diag/Page';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';

function mount(hash: string) {
  window.location.hash = `#/diag?${hash}`;
  const client = createQueryClient();
  mountPage(DiagPage, `/?still=1&${hash}`, { client, page: 'diag' });
  return client;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
  vi.useRealTimers();
});

it('counts stalls against the frame target in effect for each second of the last minute, and names the render scale in use', async () => {
  setDevMode(true);
  const fake = window.agenticComplex!;
  window.agenticComplex = { ...fake, avatar: { ...fake.avatar, onStats: (send) => {
    send({ at: NOW - 61_000, fps: 20, target_fps: 60, p95_ms: 60, render_scale: 100 });
    send({ at: NOW - 1990, fps: 30, target_fps: 30, p95_ms: 33.3, render_scale: 100 });
    send({ at: NOW - 990, fps: 59, target_fps: 60, p95_ms: 21, render_scale: 100 });
    send({ at: NOW, fps: 112, target_fps: 120, p95_ms: 10, render_scale: 70 });
    return () => {};
  } } };
  mount('tab=overview');
  expect(await screen.findByText(/近 60 秒内有 2 秒 P95 超出预算/)).toBeTruthy();
  expect(screen.getByText(/渲染比例 70%/)).toBeTruthy();
});

describe('diag screen recording', () => {
  const answer = (perms: Record<string, string>) => {
    const fake = window.agenticComplex!;
    const status = vi.fn(async () => perms);
    window.agenticComplex = { ...fake, permissions: { ...fake.permissions, status: status as unknown as typeof fake.permissions.status } };
    return status;
  };

  it('a shell that has no screen recording permission (Windows) shows no 屏幕录制未授权', async () => {
    const status = answer({ microphone: 'granted', notifications: 'granted' });
    mount('tab=overview');
    await waitFor(() => expect(status).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')).not.toBeNull());
    await act(async () => {});
    expect(screen.queryByText(/屏幕录制未授权/)).toBeNull();
  });
});

it('names a config.json that could not be read as the cause, and offers its file in place of a restart', async () => {
  const fake = window.agenticComplex!;
  const snap = await fake.app.runtime();
  const down = { ...snap, config_error: 'JSON 无效', agentd_connection: 'offline' as const, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'stopped' as const, pid: null } } };
  window.agenticComplex = { ...fake, app: { ...fake.app, onRuntime: (cb) => (cb(down), () => {}) }, agentd: { ...fake.agentd, request: () => Promise.reject({ code: 'offline' }) } };
  mount('tab=overview');
  const bar = (await screen.findByText(/配置文件读取失败/)).closest<HTMLElement>('[role="alert"]')!;
  expect(within(bar).getByRole('button', { name: '打开配置文件' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重启后台服务' })).toBeNull();
  expect(screen.queryByText('没有响应')).toBeNull();
});

it('names a config.json that broke while the app runs, and drops it once the file loads', async () => {
  const fake = window.agenticComplex!;
  const snap = await fake.app.runtime();
  let push: (s: typeof snap) => void = () => {};
  window.agenticComplex = { ...fake, app: { ...fake.app, onRuntime: (cb) => { push = cb; cb(snap); return () => {}; } } };
  mount('tab=overview');
  await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')).not.toBeNull());
  act(() => push({ ...snap, config_broke: 'JSON 无效' }));
  const bar = (await screen.findByText(/配置文件读取失败/)).closest<HTMLElement>('[role="alert"]')!;
  expect(bar.textContent).toContain('JSON 无效');
  expect(bar.textContent).not.toContain('没有启动');
  expect(within(bar).getByRole('button', { name: '打开配置文件' })).toBeTruthy();
  act(() => push(snap));
  expect(screen.queryByText(/配置文件读取失败/)).toBeNull();
});

describe('diag restart', () => {
  /** The shell pushes agentd's process changed so. */
  let agentd: (now: Partial<RuntimeSnapshot['processes']['agentd']>) => void;
  let restarts: string[];
  /** Ends the restart under way: agentd runs, or did not start. */
  let end: (ok: boolean) => void;
  let push: (e: StreamEvent) => void;
  let reopened: () => void;
  beforeEach(async () => {
    restarts = [];
    push = () => {};
    const fake = window.agenticComplex!;
    let runtime = await fake.app.runtime();
    let send = (_: RuntimeSnapshot) => {};
    agentd = (now) => {
      runtime = { ...runtime, processes: { ...runtime.processes, agentd: { ...runtime.processes.agentd, ...now } } };
      act(() => send(runtime));
    };
    agentd({ pid: 100 });
    window.agenticComplex = {
      ...fake,
      app: { ...fake.app, runtime: async () => runtime, onRuntime: (on) => (on(runtime), (send = on), () => {}) },
      supervisor: { ...fake.supervisor, restart: (t) => new Promise<void>((resolve, reject) => { restarts.push(t); end = (ok) => (ok ? resolve() : reject(new Error('failed'))); }) },
      diag: { subscribe: (on, again) => ((push = on), (reopened = again ?? (() => {})), () => void (push = () => {})) },
    };
  });
  const menu = async (item: string, confirm: string) => {
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
    const dialog = screen.getByRole('dialog');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: confirm })));
  };

  it('an agentd that comes back failed is 重启失败, not 已重启', async () => {
    mount('item=agentd');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-row="agentd"]')?.textContent).toContain('pid 100'));
    await menu('重启后台服务', '重启后台服务');
    expect(restarts).toEqual(['agentd']);
    agentd({ state: 'failed', reason: 'exit 3', pid: null });
    end(false);
    await waitFor(() => expect(screen.getByText(/■ 重启失败/)).toBeTruthy());
    expect(document.body.textContent).not.toContain('已重启');
    expect(screen.getByText('后台服务未能重新启动')).toBeTruthy();
  });

  it('an agentd that comes back shows its new pid, and one that keeps failing the seconds to the next try and the cause', async () => {
    mount('item=agentd');
    render(<ToastHost />);
    const row = () => document.querySelector('[data-row="agentd"]')?.textContent;
    await waitFor(() => expect(row()).toContain('pid 100'));
    await menu('重启后台服务', '重启后台服务');
    agentd({ state: 'stopped', pid: null });
    agentd({ state: 'running', pid: 101 });
    end(true);
    await screen.findByText(/^已重启.*后台服务/);
    expect(row()).toContain('pid 101');
    agentd({ state: 'backoff', pid: null, backoff: 8, code: 'agentd_exit' });
    expect(row()).toContain('8 秒');
    expect(row()).toContain('后台服务意外退出');
  });

  it('the curves reach back before the page opened', async () => {
    mount('');
    await waitFor(() => expect(document.querySelector('[data-page="diag"]')?.textContent).toContain('近 30 分钟'));
  });

  it('全部重启 and the one on a plate ask first, and a process that is restarting is not restarted again', async () => {
    mount('item=agentd');
    render(<ToastHost />);
    const row = () => within(document.querySelector<HTMLElement>('[data-row="agentd"]')!);
    await waitFor(() => expect(row().getByRole('button', { name: '重启' })).toBeTruthy());
    fireEvent.click(row().getByRole('button', { name: '重启' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(restarts).toEqual([]);
    fireEvent.click(row().getByRole('button', { name: '重启' }));
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重启后台服务' })));
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '全部重启' }));
    expect(restarts).toEqual(['agentd']);
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重启' })));
    expect(restarts).toEqual(['agentd']);
    await screen.findByText('后台服务正在重启');
  });

  it.each([['hidden', '当前未显示角色'], ['without a model', '无桌面形象'], ['not there', '当前无可用角色']] as const)('offers no restart of a character that is %s, and shows the hidden one', async (is, why) => {
    const hidden = is === 'hidden', none = is === 'not there';
    const { app, character, avatar } = window.agenticComplex!;
    const now = await app.runtime(), roster = await character.list();
    vi.spyOn(app, 'onRuntime').mockImplementation((on) => (on({ ...now, visibility: { hidden: !none }, processes: { ...now.processes, avatar: { ...now.processes.avatar, state: 'stopped', pid: null } },
      ...(none && { character: { ...now.character, current: null }, avatar: { ...now.avatar, character: null } }) }), () => {}));
    vi.spyOn(character, 'list').mockResolvedValue(none ? [] : roster.map((c) => ({ ...c, renderEnabled: hidden })));
    const show = vi.spyOn(avatar, 'setVisible');
    mount('item=avatar');
    const row = () => within(document.querySelector<HTMLElement>('[data-row="avatar"]')!);
    await waitFor(() => expect(row().getByText(why)).toBeTruthy());
    expect(row().queryByRole('button', { name: '重启' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['重启后台服务', ...(hidden ? ['显示角色'] : [])]);
    expect(row().queryAllByRole('button', { name: '显示角色' })).toHaveLength(hidden ? 1 : 0);
    if (!hidden) return;
    fireEvent.click(screen.getByRole('menuitem', { name: '显示角色' }));
    fireEvent.click(row().getByRole('button', { name: '显示角色' }));
    expect(show.mock.calls).toEqual([[true], [true]]);
  });

  it('keeps the meeting state received while the first status is on its way', async () => {
    const api = window.agenticComplex!.agentd;
    const request = api.request.bind(api);
    let deliver: (() => void) | undefined;
    const gate = { ...DIAG_STATE.gate, why: ['meeting'] };
    vi.spyOn(api, 'request').mockImplementation(async (verb, path, body, headers) => {
      if (path !== '/diag/state') return request(verb, path, body, headers);
      if (deliver) return { status: 200, body: { ...DIAG_STATE, gate } };
      await new Promise<void>((done) => { deliver = done; });
      return { status: 200, body: DIAG_STATE };
    });
    mount('tab=usage');
    await waitFor(() => expect(deliver).toBeDefined());
    await act(async () => {
      push({ event: 'blocks', id: 'b', data: JSON.stringify({ gate }) });
      deliver!();
    });
    await waitFor(() => expect(document.querySelector('[data-row="gate"]')?.textContent ?? '').toContain('会议'));
  });

  it('shows the state the stream sends, reads all again after a gap or a reconnect, and stops while paused', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const state = (meeting: boolean) => act(async () => push({ event: 'state', id: 'b', data: JSON.stringify({ ...DIAG_STATE, gate: { ...DIAG_STATE.gate, why: meeting ? ['meeting'] : [] } }) } as StreamEvent));
    const speech = () => document.querySelector('[data-row="gate"]')?.textContent ?? '';
    /** `then` reads the turns again, which no stream event carries. */
    const rereads = async (then: () => void) => {
      request.mockClear();
      await act(async () => then());
      await waitFor(() => expect(request.mock.calls.map(([, path]) => path.split('?')[0])).toContain('/trace/turns'));
    };
    mount('tab=usage');
    await waitFor(() => expect(speech()).toContain('无拦截条件'));
    await state(true);
    await waitFor(() => expect(speech()).toContain('会议'));
    await rereads(() => push({ event: 'gap', id: null, data: '{}' }));
    await rereads(() => reopened());
    await state(true);
    await waitFor(() => expect(speech()).toContain('会议'));
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    await state(false);
    expect(speech()).toContain('会议');
    await rereads(() => fireEvent.click(screen.getByRole('button', { name: '继续' })));
  });
});

it.each([['z', 'x', 'ZX'], ['', 'x', 'X'], ['', '', null]])('the key legend names the keys the user set for the tabs (%s, %s)', async (previous, next, shown) => {
  const fake = window.agenticComplex!;
  const read = async () => {
    const now = await fake.settings.read();
    return { ...now, saved: { ...now.saved, hk_tab_previous: previous, hk_tab_next: next } };
  };
  window.agenticComplex = { ...fake, settings: { ...fake.settings, read } };
  mount('tab=overview');
  await screen.findByText('跳转页签');
  await waitFor(() => expect(screen.queryByText('切换页签')?.textContent?.replace('切换页签', '') ?? null).toBe(shown));
});

it('names every kind of model use, background tasks too', async () => {
  setDevMode(true);
  mount('tab=usage');
  const uses = await screen.findByRole('list', { name: '按调用次数' });
  expect(uses.textContent).toContain('后台任务');
  expect(uses.textContent).not.toMatch(/[a-z]+_[a-z]+/);
});

it('an address that names a removed tab opens the overview', async () => {
  mount('tab=lanes');
  expect((await screen.findByRole('tab', { name: '总览' })).getAttribute('aria-selected')).toBe('true');
});

describe('diag without 开发者模式', () => {
  beforeEach(() => setDevMode(false));

  it('says what runs, what was spent and why a turn failed, and restarts and copies, without the internal numbers', async () => {
    const fake = window.agenticComplex!;
    const restart = vi.fn(async () => {});
    const errors = async () => ({ records: [{ source: 'agentd' as const, at: NOW, component: 'agentd', code: 'quota_exhausted', message: 'text turn failed', detail: 'openai/gpt-5.5: HTTP 429', turn_id: 'turn-9', trace_id: 'trace-9', req: null, count: 1 }] });
    window.agenticComplex = { ...fake, supervisor: { ...fake.supervisor, restart }, logs: { ...fake.logs, errors } };
    mount('turn=turn-9');
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'AI 引擎' })).getAllByText(/余额不足/).length).toBeGreaterThan(0));
    expect(document.querySelector('[data-nav-target="error-turn-9"]')!.textContent).toContain('×1');
    const page = () => document.querySelector('[data-page="diag"]')!.textContent;
    const internal = /pid|P95|CPU|quota_exhausted|HTTP 429|被拦|openai/;
    expect(page()).not.toMatch(internal);
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['总览', '发言与用量', '错误']);
    cleanup();
    mount('tab=usage');
    await waitFor(() => expect(page()).toMatch(/\$0\.42.*花费/));
    expect(page()).not.toMatch(internal);
    cleanup();
    mount('item=agentd');
    await waitFor(() => expect(page()).toContain('连接正常'));
    expect(page()).not.toMatch(internal);
    expect(screen.queryByRole('button', { name: '日志' })).toBeNull();
    expect(screen.getByRole('button', { name: '复制诊断信息' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '重启后台服务' }));
    expect(restart).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重启后台服务' }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith('agentd'));
  });
});

it.each([[false, false], [true, true]])('an opened error record tells its raw text only in developer mode (%s)', async (dev, raw) => {
  setDevMode(dev);
  mount('tab=errors&item=shell');
  const list = await screen.findByRole('region', { name: '应用界面' });
  for (const head of within(list).getAllByRole('button', { expanded: false })) fireEvent.click(head);
  expect(list.querySelectorAll('li').length).toBeGreaterThan(1);
  expect(list.textContent!.includes('FactList.tsx')).toBe(raw);
  expect(list.innerHTML.includes('op_failed')).toBe(raw);
});

it('groups pilots routes under external_access and dances bridge ops under dance', () => {
  expect(rowOfError({ component: 'agentd', code: 'conflict', req: 'POST /pilots/bots' })).toBe('external_access');
  expect(rowOfError({ component: 'shell', code: 'op_failed', req: 'dances.change' })).toBe('dance');
});

it('re-reads turns and avatar details when returning to Diagnostics before cache eviction', async () => {
  setDevMode(true);
  const fake = window.agenticComplex!;
  const request = vi.spyOn(fake.agentd, 'request');
  const details = vi.spyOn(fake.avatar, 'details');
  const client = createQueryClient();
  const open = (tab: string) => {
    window.location.hash = `#/diag?tab=${tab}`;
    return mountPage(DiagPage, `/?still=1&tab=${tab}`, { client, page: 'diag' });
  };
  const turnReads = () => request.mock.calls.filter(([, path]) => path.startsWith('/trace/turns')).length;

  let view = open('overview');
  await waitFor(() => expect(details).toHaveBeenCalledTimes(1));
  view.unmount();
  view = open('overview');
  await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
  view.unmount();

  view = open('usage');
  await waitFor(() => expect(turnReads()).toBe(1));
  view.unmount();
  view = open('usage');
  await waitFor(() => expect(turnReads()).toBe(2));
});
