// 「让角色看看」 on the fix card: the preview request carries the card's error, its recent records and the app's state; only the
// ticked items go to /say/look; her answer offers the fix buttons she picked from the action table, each run only on a click.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createFakeBridge } from '../../src/bridge/fake';
import { RUNTIME_ERROR } from '../../src/domain/runtimeError';
import { FixCard } from '../../src/features/fix';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';

let bridge: ReturnType<typeof createFakeBridge>;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  setPlugins({});
  vi.restoreAllMocks();
});

type Reply = (body: unknown) => AgentdResponse<unknown>;

/** Answers `METHOD /path` from `over`, every other request from the fake bridge; returns the spy. */
function answer(over: Record<string, Reply>) {
  const real = bridge.agentd.request.bind(bridge.agentd);
  return vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    const r = over[`${method} ${path}`];
    return r ? Promise.resolve(r(body)) : real(method as never, path, body);
  }) as typeof bridge.agentd.request);
}

const bodiesOf = (spy: ReturnType<typeof answer>, route: string) => spy.mock.calls.filter((c) => `${c[0]} ${c[1]}` === route).map((c) => c[2] as Record<string, unknown>);

const R = (code: string, component: string, at: number): ErrorRecordRow => ({ source: 'agentd', at, component, code, message: `${code} message`, detail: null, turn_id: null, trace_id: null, req: null, count: 1 });

const ask = () => screen.findByRole('button', { name: '让角色看看' });

/** The look's `data-look` part once it shows: off (its reason), answer (her box) or failed. */
const part = (name: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-look="${name}"]`);
    if (!el) throw new Error(`no ${name}`);
    return el;
  });

async function openPreview() {
  const btn = await ask();
  await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(btn);
  await screen.findByRole('checkbox', { name: '错误' });
}

describe('让角色看看', () => {
  it('sends the preview only records of the same code or component from the last hour, at most 20', async () => {
    const now = Date.now();
    const rows = [
      R('auth_expired', 'agentd', now - 100),
      R('timeout', 'voice', now - 500),
      ...Array.from({ length: 22 }, (_, i) => R('speech_failed', 'voice', now - (i + 1) * 1000)),
      R('speech_failed', 'voice', now - 2 * 3600_000),
    ];
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: rows });
    const spy = answer({});
    render(<FixCard code="speech_failed" detail="timeout from tts" />);
    await openPreview();
    const [body] = bodiesOf(spy, 'POST /say/look/preview');
    expect(body?.code).toBe('speech_failed');
    expect(body?.detail).toBe('timeout from tts');
    const records = body?.records as Array<{ t: string; component: string; code: string; message: string | null; detail: string | null }>;
    expect(records).toHaveLength(20);
    expect(records[0]).toEqual({ t: new Date(now - 500).toISOString(), component: 'voice', code: 'timeout', message: 'timeout message', detail: null });
    expect(records.every((r) => r.component === 'voice')).toBe(true);
    expect(records.every((r) => now - Date.parse(r.t) <= 3600_000)).toBe(true);
    expect(body?.app).toEqual({ version: '0.0.0-fake', os: 'macOS 26.1.0', processes: { agentd: 'running', avatar: 'running' } });
  });

  it('leaves an unticked item out of /say/look, and 发送 needs a ticked item', async () => {
    const spy = answer({});
    render(<FixCard code="speech_failed" />);
    await openPreview();
    const labels = ['错误', '最近记录', '版本与进程', '后台状态', '手册条目'];
    for (const name of labels) expect((screen.getByRole('checkbox', { name }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '最近记录' }));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(bodiesOf(spy, 'POST /say/look')).toHaveLength(1));
    const sent = bodiesOf(spy, 'POST /say/look')[0]!;
    expect(sent.code).toBe('speech_failed');
    expect((sent.items as Array<{ id: string }>).map((i) => i.id)).toEqual(['error', 'app', 'status', 'manual']);

    cleanup();
    render(<FixCard code="speech_failed" />);
    await openPreview();
    for (const name of labels) fireEvent.click(screen.getByRole('checkbox', { name }));
    const send = screen.getByRole('button', { name: '发送' });
    expect(send.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(send);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(bodiesOf(spy, 'POST /say/look')).toHaveLength(1);
  });

  it('shows her answer with exactly the fixes she picked, each run only on a click', async () => {
    answer({ 'POST /say/look': () => ({ status: 200, body: { text: '账号登录过期了，先去内核设置重新登录。', actions: ['open_kernel', 'restart_backend'] } }) });
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    const her = (await bridge.character.list()).find((c) => c.active)!;
    render(<FixCard code="auth_expired" />);
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const box = await part('answer');
    expect(box.textContent).toContain('账号登录过期了，先去内核设置重新登录。');
    await waitFor(() => expect(box.textContent).toContain(her.name));
    expect(within(box).getAllByRole('button').map((b) => b.textContent)).toEqual(['打开内核设置»', '重启后台服务']);
    expect(restart).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    fireEvent.click(within(box).getByRole('button', { name: /打开内核设置/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    fireEvent.click(within(box).getByRole('button', { name: '重启后台服务' }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('is off with the reason when generation is unavailable', async () => {
    answer({ 'GET /capabilities': () => ({ status: 200, body: { plugins: {}, items: { generation: { state: 'unavailable', reason: 'no_llm' }, mouth: { state: 'ready', reason: null } }, at: '' } }) });
    render(<FixCard code="timeout" />);
    expect(await screen.findByText('还没有可用的对话模型')).toBeTruthy();
    expect((await ask()).getAttribute('aria-disabled')).toBe('true');
    expect((await part('off')).querySelector('[data-stub="FixActions"]')?.getAttribute('data-code')).toBe('no_llm');
  });

  it('words a kernel reason the error table lacks as the settings page does, and offers the kernel settings', async () => {
    answer({ 'GET /capabilities': () => ({ status: 200, body: { plugins: {}, items: { generation: { state: 'unavailable', reason: 'sign_in_required' }, mouth: { state: 'ready', reason: null } }, at: '' } }) });
    render(<FixCard code="timeout" />);
    const off = await part('off');
    expect(off.textContent).toContain(RUNTIME_ERROR.sign_in_required!.label);
    expect(within(off).getByRole('button', { name: /打开内核设置/ })).toBeTruthy();
  });

  it('is off with the reason when light_ai is off, and offers its switch', async () => {
    setPlugins({ 'plugins.light_ai': false });
    render(<FixCard code="timeout" />);
    expect(await screen.findByText('「AI 对话」已关闭')).toBeTruthy();
    expect((await ask()).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'plugins.light_ai' })}`);
  });

  it('is off with the reason when agentd does not answer, and offers a restart', async () => {
    answer({ 'GET /capabilities': () => ({ status: 0, body: null, error: { code: 'offline' } }) });
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    render(<FixCard code="timeout" />);
    expect(await screen.findByText('后台服务未运行')).toBeTruthy();
    expect((await ask()).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(await part('off')).getByRole('button', { name: '重启后台服务' }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('shows a /say/look failure’s reason, its fixes and 重试', async () => {
    const spy = answer({ 'POST /say/look': () => ({ status: 400, body: { error: 'auth_expired' }, error: { code: 'auth_expired' } }) });
    render(<FixCard code="timeout" />);
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const failed = await part('failed');
    expect(failed.textContent).toContain('对话用的模型账号登录已过期');
    expect(within(failed).getByRole('button', { name: /打开内核设置/ })).toBeTruthy();
    fireEvent.click(within(failed).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(bodiesOf(spy, 'POST /say/look')).toHaveLength(2));
  });
});
