// 「让角色看看」 on an error's paper in 公告 › 排障: the preview request carries the error, its recent records and the app's state;
// only the ticked items go to /say/look; her answer offers the fix buttons she picked from the action table, each run only on a click.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import type { AgentdResponse } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireRuntimePublic } from '../../src/domain';
import { RUNTIME_ERROR } from '../../src/domain/runtimeError';
import type { HelpActions } from '../../src/features/help/parts';
import { ErrorPaper } from '../../src/features/help/TroubleTab';
import i18n from '../../src/i18n';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';

let bridge: ReturnType<typeof createFakeBridge>;
let client: QueryClient;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  client = createQueryClient();
});
afterEach(async () => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  setPlugins({});
  vi.restoreAllMocks();
  await i18n.changeLanguage('zh-Hans');
});

type Reply = (body: unknown) => AgentdResponse<unknown> | Promise<AgentdResponse<unknown>> | undefined;

/** Answers `METHOD /path` from `over`, every other request (and one `over` leaves undefined) from the fake bridge; returns the spy. */
function answer(over: Record<string, Reply>) {
  const real = bridge.agentd.request.bind(bridge.agentd);
  return vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    const r = over[`${method} ${path}`]?.(body);
    return r ? Promise.resolve(r) : real(method as never, path, body);
  }) as typeof bridge.agentd.request);
}

const HELP = { leave: (then: () => void) => then() } as HelpActions;

/** The paper 公告 › 排障 shows for an error of `code`, its detail `detail`. */
function show(code: string, detail: string | null = null) {
  render(
    <QueryClientProvider client={client}>
      <ErrorPaper record={{ ...R(code, 'agentd', Date.now()), message: '', detail }} actions={HELP} />
    </QueryClientProvider>,
  );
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
    show('speech_failed', 'timeout from tts');
    await openPreview();
    const [body] = bodiesOf(spy, 'POST /say/look/preview');
    expect(body?.code).toBe('speech_failed');
    expect(body?.detail).toBe('timeout from tts');
    const records = body?.records as Array<{ t: string; component: string; code: string; message: string | null; detail: string | null }>;
    expect(records).toHaveLength(20);
    expect(records[0]).toEqual({ t: new Date(now - 500).toISOString(), component: 'voice', code: 'timeout', message: 'timeout message', detail: null });
    expect(records.every((r) => r.component === 'voice')).toBe(true);
    expect(records.every((r) => now - Date.parse(r.t) <= 3600_000)).toBe(true);
    expect(body?.app).toEqual({ version: '0.2.0', os: 'macOS 26.1.0', processes: { agentd: 'running', avatar: 'running' } });
  });

  it('leaves an unticked item out of /say/look, and 发送 needs a ticked item', async () => {
    const spy = answer({});
    show('speech_failed');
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
    show('speech_failed');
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
    show('auth_expired');
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const box = await part('answer');
    expect(box.textContent).toContain('账号登录过期了，先去内核设置重新登录。');
    await waitFor(() => expect(box.textContent).toContain(her.name));
    expect(within(box).getAllByRole('button')).toHaveLength(2);
    expect(restart).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    fireEvent.click(within(box).getByRole('button', { name: /打开 AI 引擎设置/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    fireEvent.click(within(box).getByRole('button', { name: '重启后台服务' }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('is off with the reason when light_ai is off, and offers its switch', async () => {
    setPlugins({ 'plugins.light_ai': false });
    show('timeout');
    expect(await screen.findByText('「AI 对话」已关闭')).toBeTruthy();
    expect((await ask()).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'perm', item: 'plugins.light_ai' })}`);
  });

  it('shows a /say/look failure’s reason, its fixes and 重试', async () => {
    const spy = answer({ 'POST /say/look': () => ({ status: 400, body: { error: 'auth_expired' }, error: { code: 'auth_expired' } }) });
    show('timeout');
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const failed = await part('failed');
    expect(failed.textContent).toContain('对话用的模型账号登录已过期');
    expect(within(failed).getByRole('button', { name: /打开 AI 引擎设置/ })).toBeTruthy();
    fireEvent.click(within(failed).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(bodiesOf(spy, 'POST /say/look')).toHaveLength(2));
  });

  it('is offered by the judge route, which answers it, not by the main kernel', async () => {
    const rt = (await bridge.agentd.request<WireRuntimePublic>('GET', '/character/runtime')).body!;
    const caps = (await bridge.agentd.request<{ items: Record<string, unknown> }>('GET', '/capabilities')).body!;
    const judge = (ready: boolean, error: string | null) => ({ status: 200, body: { ...rt, routes: { ...rt.routes, judge: { ...rt.routes.judge, follows_main: false, ready, error } } } });
    answer({
      'GET /capabilities': () => ({ status: 200, body: { ...caps, items: { ...caps.items, generation: { state: 'unavailable', reason: 'native_login_required' } } } }),
      'GET /character/runtime': () => judge(true, null),
    });
    show('timeout');
    await openPreview();

    cleanup();
    vi.restoreAllMocks();
    client = createQueryClient();
    answer({ 'GET /character/runtime': () => judge(false, 'missing_anthropic_api_key') });
    show('timeout');
    expect(await screen.findByText(RUNTIME_ERROR.missing_anthropic_api_key!.label)).toBeTruthy();
    expect((await ask()).getAttribute('aria-disabled')).toBe('true');
  });

  it('is offered again on the same paper once the background service is back', async () => {
    let up = false;
    const offline = () => (up ? undefined : { status: 0, body: null, error: { code: 'offline' } });
    answer({ 'GET /capabilities': offline, 'GET /character/runtime': offline });
    let push!: (s: RuntimeSnapshot) => void;
    refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
    show('timeout');
    expect(await screen.findByText('后台服务未运行')).toBeTruthy();
    const snap = await bridge.app.runtime();
    const agentd = (state: 'stopped' | 'running') => push({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state } } });
    agentd('stopped');
    up = true;
    agentd('running');
    await waitFor(() => expect(screen.queryByText('后台服务未运行')).toBeNull());
    await openPreview();
  });

  it('keeps 取消 while she reads, and says what it waits for', async () => {
    const spy = answer({ 'POST /say/look': () => new Promise<never>(() => {}) });
    show('timeout');
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('正在请角色看这条错误…')).toBeTruthy();
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(cancel.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(cancel);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(bodiesOf(spy, 'POST /say/look')).toHaveLength(1);
  });

  it('shows the masks in the preview and her answer in the display language, and sends the text as agentd gave it', async () => {
    await i18n.changeLanguage('en');
    const masked = 'call [已遮蔽:电话]';
    const spy = answer({
      'POST /say/look/preview': () => ({ status: 200, body: { items: [{ id: 'error', text: masked }] } }),
      'POST /say/look': () => ({ status: 200, body: { text: 'key [已遮蔽:密钥]', actions: [] } }),
    });
    show('timeout');
    const btn = await screen.findByRole('button', { name: 'Let the Operator look' });
    await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(btn);
    expect((await part('preview')).textContent).toContain('call [hidden: phone]');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await part('answer')).textContent).toContain('key [hidden: key]');
    expect(bodiesOf(spy, 'POST /say/look')[0]?.items).toEqual([{ id: 'error', text: masked }]);
  });
});
