// Diag: five tabs — 总览 rows, 进程 curves, 渲染 frames, 管道 flow with hours and model calls, 状态 blocks.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ProcessState, StreamEvent } from '../../src/bridge/protocol';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import type { Turn } from '../../src/domain';
import { isoWithOffset } from '../../src/domain/units';
import { DIAG_STATE } from '../../src/mock/diag';
import { setDevMode } from '../../src/shell/devMode';
import { ToastHost } from '../../src/shell/toast';
import { NOW } from '../../src/mock/fixtures';
import { flowOf, pathOf } from '../../src/pages/diag/flow';
import { bucketsOf } from '../../src/pages/diag/HourBars';
import { DiagPage } from '../../src/pages/diag/Page';
import type { WireTraceEvent } from '../../src/pages/diag/wire';

function mount(hash: string) {
  window.location.hash = `#/diag?${hash}`;
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&${hash}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

const node = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label^="${label} │ "]`);
const row = (key: string) => document.querySelector<HTMLElement>(`[data-row="${key}"]`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.useRealTimers();
});

describe('diag page', () => {
  it('with 开发者模式 off the page does not open: no tab is drawn and it goes to 主页', async () => {
    setDevMode(false);
    try {
      const root = createRootRoute({ component: DiagPage });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/diag?still=1&tab=state'] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(router.state.location.pathname).toBe('/home'));
      expect(screen.queryByRole('tablist', { name: '诊断页签' })).toBeNull();
    } finally {
      setDevMode(true);
    }
  });

  it('总览 says an unreachable voice and offers 重新连接 on its row', async () => {
    mount('');
    await waitFor(() => expect(row('voice')).not.toBeNull());
    expect(within(row('voice')!).getByText('无法连接')).toBeTruthy();
    expect(within(row('voice')!).getByRole('button', { name: '重新连接' })).toBeTruthy();
  });

  it('重新连接 on the voice row keeps the snapshot\'s read time', async () => {
    const client = mount('');
    await waitFor(() => expect(within(row('voice')!).getByRole('button', { name: '重新连接' })).toBeTruthy());
    const read = client.getQueryState(DIAG_STATE_KEY)!.dataUpdatedAt;
    vi.setSystemTime(NOW + 60_000);
    fireEvent.click(within(row('voice')!).getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(within(row('voice')!).getByText('就绪')).toBeTruthy());
    expect(client.getQueryState(DIAG_STATE_KEY)!.dataUpdatedAt).toBe(read);
  });

  it('进程 lists the voice engine\'s gsv_server and text sidecar with their pids and curves when the shell reports them', async () => {
    mount('tab=proc');
    const proc = (k: string) => document.querySelector<HTMLElement>(`[data-nav-target="proc-${k}"]`);
    await waitFor(() => expect(proc('voice')).not.toBeNull());
    expect(proc('voice')!.textContent).toContain('GPT-SoVITS 引擎');
    expect(proc('voice')!.textContent).toMatch(/pid \d+/);
    expect(proc('voiceText')!.textContent).toContain('语音文本前端');
    expect(within(proc('voiceText')!).queryByRole('button', { name: '重启' })).toBeNull();
    cleanup();
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const state = bridge.supervisor.state;
    bridge.supervisor.state = async () => {
      const { voice: _v, voiceText: _t, ...rest } = (await state()) as Record<string, ProcessState>;
      return rest as Awaited<ReturnType<typeof state>>;
    };
    window.agenticComplex = bridge;
    mount('tab=proc');
    await waitFor(() => expect(proc('agentd')).not.toBeNull());
    expect([proc('voice'), proc('voiceText')]).toEqual([null, null]);
  });

  it('日志 lists the voice engine and its text frontend after 外部服务', async () => {
    mount('tab=logs');
    const rail = await screen.findByRole('complementary', { name: '来源' });
    await waitFor(() => expect(rail.textContent).toContain('语音文本前端'));
    const text = rail.textContent!;
    expect(text.indexOf('外部服务')).toBeLessThan(text.indexOf('语音引擎'));
    expect(text.indexOf('语音引擎')).toBeLessThan(text.indexOf('语音文本前端'));
    expect(text.indexOf('语音文本前端')).toBeLessThan(text.indexOf('界面'));
  });

  it('总览 lists the parts under 服务 and the pipeline tab is 管道, one name each', async () => {
    mount('');
    await waitFor(() => expect(row('agentd')).not.toBeNull());
    expect(screen.getByRole('heading', { name: /^服务/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /管道/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('链路');
  });

  it('a row\'s › opens its tab', async () => {
    mount('');
    await waitFor(() => expect(row('flow')).not.toBeNull());
    fireEvent.click(within(row('flow')!).getByRole('button', { name: '查看管道' }));
    expect(window.location.hash).toContain('/diag?tab=flow');
  });

  it('item=avatar highlights that row on 总览; item=usage opens 管道 at 模型调用; item=state opens 状态', async () => {
    mount('item=avatar');
    await waitFor(() => expect(row('avatar')?.querySelector('[data-hl]')).not.toBeNull());
    cleanup();
    mount('item=usage');
    expect(await screen.findByRole('region', { name: '模型调用' })).toBeTruthy();
    expect(document.querySelector('[data-nav-target="diag-usage"]')).not.toBeNull();
    cleanup();
    mount('item=state');
    await waitFor(() => expect(document.querySelector('[data-nav-target="diag-state"]')).not.toBeNull());
  });

  it('状态 shows how many completed lines were in another language than the reply language', async () => {
    mount('tab=state');
    await waitFor(() => expect(screen.getByText(/回答语言错配/).textContent).toBe('回答语言错配 1/23'));
    expect(screen.getByRole('region', { name: '主动发言闸门' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '现在' })).toBeTruthy();
  });

  it('管道: a node opens its detail; 取消选中 and Esc close it', async () => {
    mount('tab=flow');
    await waitFor(() => expect(node('语音')).not.toBeNull());
    fireEvent.click(node('语音')!);
    expect(node('语音')!.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '取消选中' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消选中' }));
    expect(node('语音')!.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(node('语音')!);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(node('语音')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('管道: 观察, 解读 and 记忆提取 keep no count and open their 记忆管线 station', async () => {
    mount('tab=flow');
    await waitFor(() => expect(node('观察')).not.toBeNull());
    expect(node('观察')!.textContent).toContain('记忆管线');
    fireEvent.click(node('记忆提取')!);
    expect(window.location.hash).toContain('/memory?view=pipeline&station=mem');
  });

  it('the 7 天 range re-reads /trace/turns a week back', async () => {
    const calls: string[] = [];
    const fake = window.agenticComplex!;
    window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request: (m, p, b) => (calls.push(p), fake.agentd.request(m, p, b)) } };
    mount('tab=flow');
    await waitFor(() => expect(node('模型')).not.toBeNull());
    fireEvent.click(screen.getByRole('radio', { name: '7 天' }));
    const week = encodeURIComponent(isoWithOffset(NOW - 7 * 86_400_000));
    await waitFor(() => expect(calls).toContain(`/trace/turns?since=${week}&limit=200`));
  });

  it('reads the events of the 12 newest failed turns of the hour only', async () => {
    const calls: string[] = [];
    const fake = window.agenticComplex!;
    const failed = Array.from({ length: 20 }, (_, i) => ({ trace_id: `f${i}`, turn_id: `f${i}`, source: 'text', head: null, len: null, producers: [], started_at: isoWithOffset(NOW - (20 - i) * 60_000), result: 'failed', duration_ms: 10 }));
    window.agenticComplex = {
      ...fake,
      agentd: {
        ...fake.agentd,
        request: async (m, p, b) => {
          calls.push(p);
          return p.startsWith('/trace/turns?') ? { status: 200, body: { turns: failed } as never } : fake.agentd.request(m, p, b);
        },
      },
    };
    mount('tab=flow');
    await waitFor(() => expect(node('模型')).not.toBeNull());
    await waitFor(() => expect(calls.filter((p) => p.startsWith('/trace/turns/')).length).toBeGreaterThan(0));
    await act(async () => {});
    expect(calls.filter((p) => p.startsWith('/trace/turns/')).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `/trace/turns/f${i + 8}`).sort());
  });

  it('an hour bar opens 对话轮次 at that hour', async () => {
    mount('tab=flow');
    await waitFor(() => expect(node('模型')).not.toBeNull());
    const bars = screen.getAllByRole('button', { name: /轮，失败 \d+，在对话轮次中打开$/ });
    expect(bars).toHaveLength(24);
    fireEvent.click(bars[23]!);
    expect(window.location.hash).toMatch(/\/diag\?tab=turns&at=\d+/);
  });

  it('管道: a main-line node reads its p50 from /diag/state stages', async () => {
    mount('tab=flow');
    await waitFor(() => expect(node('模型')!.getAttribute('aria-label')).toContain('p50 3.1 s'));
  });

  it('sparse: the coding-tool lane is idle', async () => {
    mount('tab=flow&demo=sparse');
    await waitFor(() => expect(node('会话')).not.toBeNull());
    expect(node('会话')!.getAttribute('data-st')).toBe('idle');
  });

  it('error: agentd gone shows the alert with 重启后台服务 and disables 暂停', async () => {
    mount('state=error');
    const alert = (await screen.findByText('后台服务没有响应')).closest('[role="alert"]') as HTMLElement;
    expect(within(alert).getByRole('button', { name: /重启后台服务/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '暂停' }).getAttribute('aria-disabled')).toBe('true');
  });

});

describe('diag restart', () => {
  let sup: Record<'agentd' | 'avatar', ProcessState>;
  let restarts: string[];
  let reads: number;
  let push: (e: StreamEvent) => void;
  beforeEach(() => {
    sup = { agentd: { state: 'running', pid: 100 }, avatar: { state: 'running', pid: 200 } };
    restarts = [];
    reads = 0;
    push = () => {};
    const fake = window.agenticComplex!;
    window.agenticComplex = {
      ...fake,
      supervisor: { ...fake.supervisor, state: async () => ((reads += 1), sup), restart: async (t) => void restarts.push(t) },
      diag: { subscribe: (on) => ((push = on), () => {}) },
    };
  });
  const menu = async (item: string, confirm: string) => {
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
    const dialog = screen.getByRole('dialog');
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: confirm })));
  };

  it('a dispatched restart stays 正在重启 until supervisor.state shows new pids; 全部重启 names no Companion; a second restart meanwhile is not sent', async () => {
    mount('tab=proc');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')?.textContent).toContain('pid 100'));
    fireEvent.click(screen.getAllByRole('button', { name: '重启' }).find((b) => b.getAttribute('aria-haspopup') === 'menu')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '全部重启…' }));
    expect(screen.getByRole('dialog').textContent).not.toContain('Companion');
    const before = reads;
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重启' })));
    expect(restarts).toEqual(['all']);
    // The shell answered and supervisor.state was read again, still with the old pids.
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await act(async () => {});
    expect(document.body.textContent).not.toContain('已重启');
    expect(document.body.textContent).not.toContain('Companion');
    expect(screen.getAllByText('◌ 正在重启…')).toHaveLength(2);
    await menu('重启后台服务', '重启后台服务');
    expect(restarts).toEqual(['all']);
    sup = { agentd: { state: 'running', pid: 101 }, avatar: { state: 'running', pid: 201 } };
    act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
    await waitFor(() => expect(screen.getAllByText(/^✓ 已重启 │ /)).toHaveLength(2));
    expect(screen.getByText('已全部重启：后台服务、角色')).toBeTruthy();
  });

  it('an agentd that comes back failed is 重启失败, not 已重启', async () => {
    mount('tab=proc');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-nav-target="proc-agentd"]')?.textContent).toContain('pid 100'));
    await menu('重启后台服务', '重启后台服务');
    expect(restarts).toEqual(['agentd']);
    sup = { ...sup, agentd: { state: 'failed(exit 3)', pid: null } };
    act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
    await waitFor(() => expect(screen.getByText('■ 重启失败')).toBeTruthy());
    expect(document.body.textContent).not.toContain('已重启');
    expect(screen.getByText('后台服务未能重新启动')).toBeTruthy();
  });
});

describe('diag flow model', () => {
  const turn = (id: string, source: string, result: Turn['result'], at = NOW - 60_000): Turn => ({ id, turn_id: id, source, result, started_at: at, duration_ms: 1000, stages: [], marks: [] });
  const ev = (kind: string, attrs: Record<string, unknown> = {}): WireTraceEvent => ({ event_id: kind, trace_id: 't', turn_id: null, kind, status: 'ok', t_wall: isoWithOffset(NOW - 60_000), attrs });

  it('paths: proactive turns enter from the observation lane; skips stop at the judge', () => {
    expect(pathOf('proactive', 'ok').slice(0, 3)).toEqual(['obs', 'interp', 'ctx']);
    expect(pathOf('text', 'skipped')).toEqual(['input', 'ctx', 'judge']);
    expect(pathOf('text', 'failed', 'tts').at(-1)).toBe('tts');
  });

  it('counts the last hour only, puts a failure on its node, and marks an open approval', () => {
    const { nodes, edges } = flowOf({
      turns: [turn('a', 'text', 'ok'), turn('b', 'text', 'failed'), turn('old', 'text', 'ok', NOW - 7_200_000), turn('p', 'proactive', 'ok')],
      decisions: [ev('approval.opened', { request_id: 'x' })],
      since: NOW - 3_600_000,
      failAt: { b: 'tts' },
      voiceDown: false,
      hookSub: '已安装',
    });
    const by = Object.fromEntries(nodes.map((n) => [n.id, n]));
    expect(by.input?.stat?.count).toBe(2);
    expect(by.tts?.state).toBe('fail');
    expect(by.tts?.stat?.fail).toBe(1);
    expect(by.appr?.state).toBe('att');
    expect(by.hook?.sub).toBe('已安装');
    expect(edges.find((e) => e.from === 'input' && e.to === 'ctx')?.n).toBe(2);
    // The memory pipeline's stations keep no count of their own here.
    expect([by.obs?.stat, by.interp?.stat, by.memx?.stat]).toEqual([null, null, null]);
    expect([by.obs?.station, by.interp?.station, by.memx?.station]).toEqual(['obs', 'interp', 'mem']);
    expect(edges.find((e) => e.from === 'obs' && e.to === 'interp')?.n).toBeUndefined();
  });

  it('buckets 24 hours of turns with failures and the p50', () => {
    const b = bucketsOf([turn('a', 'text', 'ok', NOW - 60_000), turn('b', 'text', 'failed', NOW - 120_000)], '24h', NOW);
    expect(b).toHaveLength(24);
    expect(b.at(-1)).toMatchObject({ n: 2, fail: 1, p50: 1000 });
    expect(bucketsOf([], '7d', NOW)).toHaveLength(7);
  });
});
