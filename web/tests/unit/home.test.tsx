import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type DesktopState } from '../../src/bridge';
import type { StreamEvent } from '../../src/bridge/protocol';
import type { DesktopPresenceResponse, DiagStateResponse } from '../../src/bridge/agentd-routes.generated';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { APPROVALS, pick, QUESTIONS } from '../../src/mock/fixtures';
import { A2, A3, Q1 } from '../../src/mock/fixtures/ids';
import { Disc } from '../../src/pages/home/Disc';
import { HomePage } from '../../src/pages/home/Page';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginKey } from '../../src/shell/plugins';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { pressKey } from './pressKey';
import { settled } from './settled';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  window.location.hash = '';
});

function mount(client = createQueryClient()) {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** `mount` with every fake bridge read answered: they settle on promises and react-query's zero-delay timers, which a
 *  fake clock runs at once. Timers the page armed meanwhile (banner turn, clock) are dropped. */
async function mountRead() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    mount();
    await act(() => vi.advanceTimersByTimeAsync(100));
  } finally {
    vi.useRealTimers();
  }
}

it('with the plug-ins a new install has, the banner names the next reminder and opens the list it can be cancelled in', async () => {
  pluginsReset();
  await mountRead();
  fireEvent.click(await screen.findByRole('button', { name: /提醒.*喝水/ }));
  expect(window.location.hash).toBe('#/tasks?tab=sched');
  window.location.hash = '';
  fireEvent.click(screen.getByRole('button', { name: '定时' }));
  expect(window.location.hash).toBe('#/tasks?tab=sched');
});

describe('home disc', () => {
  it('mounts fresh buttons for a new first request, so a press begun on A never approves B', () => {
    const a = pick(APPROVALS, A2);
    const b = { ...pick(APPROVALS, A3), dangerous: false };
    const act = { onApprove: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    const props = { title: '圆盘', her: [], act, go: vi.fn(), onRetry: vi.fn() };
    const { rerender } = render(<Disc {...props} urgent={[a]} />);
    const approve = screen.getByRole('button', { name: '批准' });
    fireEvent.pointerDown(approve);
    fireEvent.mouseDown(approve);
    rerender(<Disc {...props} urgent={[b]} />);
    fireEvent.click(approve);
    expect(act.onApprove).not.toHaveBeenCalledWith(b, expect.anything());
  });

  it('lets the same go on without asking in this session when it is offered', async () => {
    const act = { onApprove: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    const item = { ...pick(APPROVALS, A2), dangerous: false, scope_ok: true };
    render(<Disc title="圆盘" her={[]} urgent={[item]} act={act} go={vi.fn()} onRetry={vi.fn()} />);
    fireEvent.click(screen.getByRole('checkbox', { name: '本会话都允许同类操作' }));
    await settled();
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    expect(act.onApprove).toHaveBeenCalledWith(item, 'allow_session');
  });

  it('work for Claude Code or Codex is approved on its full card, where the user says what it may do in the folder', () => {
    const dispatch = { target: 'codex' as const, cwd: '/w/p', source: 'agent' as const, utterance: null, modes: ['read_only', 'workspace_write'], mode: 'read_only', once: false, cwd_from: null };
    const a = { ...pick(APPROVALS, A2), approval_kind: 'dispatch' as const, dispatch };
    const go = vi.fn();
    render(<Disc title="圆盘" her={[]} urgent={[a]} act={{ onApprove: vi.fn(async () => {}), onReply: vi.fn(async () => {}) }} go={go} onRetry={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(go).toHaveBeenCalledExactlyOnceWith({ page: 'tasks', sel: a.id });
  });

  it('sends one decision per request while its reply is out', () => {
    const a = pick(APPROVALS, A2);
    const act = { onApprove: vi.fn(() => new Promise<void>(() => {})), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={[]} urgent={[a]} act={act} go={vi.fn()} onRetry={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(act.onApprove).toHaveBeenCalledTimes(1);
  });

  it('sends a question she could not go on with to its page, where its answer and the reason are', () => {
    const back = { ...pick(QUESTIONS, Q1), stuck: { answers: { scope: ['包含'] }, error: 'product_login_required' } };
    const act = { onApprove: vi.fn(async () => {}), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={[]} urgent={[back]} act={act} go={vi.fn()} onRetry={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '包含' })).toBeNull();
    screen.getByRole('button', { name: '前往回答' });
  });

  it('denies an approval on Esc from any of its buttons, as every approval surface does', () => {
    const a = { ...pick(APPROVALS, A2), dangerous: false };
    const act = { onApprove: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={[]} urgent={[a]} act={act} go={vi.fn()} onRetry={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: '详情' }), { key: 'Escape' });
    expect(act.onApprove).toHaveBeenCalledExactlyOnceWith(a, 'deny');
  });

  it.each(['pointer', 'keyboard'])('a dangerous approval needs a second, separate press by %s, and a held key is one press', (how) => {
    vi.useFakeTimers();
    const a = { ...pick(APPROVALS, A2), dangerous: true };
    const act_ = { onApprove: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={[]} urgent={[a]} act={act_} go={vi.fn()} onRetry={vi.fn()} />);
    const approve = () => screen.getByRole('button', { name: /批准$/ });
    const press = () => (how === 'pointer' ? void fireEvent.click(approve()) : pressKey(approve(), 'Enter'));
    press();
    press();
    act(() => void vi.advanceTimersByTime(1000));
    pressKey(approve(), 'Enter', true);
    expect(act_.onApprove).not.toHaveBeenCalled();
    press();
    expect(act_.onApprove).toHaveBeenCalledExactlyOnceWith(a, 'allow');
    vi.useRealTimers();
  });

  it('Esc in an input method, or while the decision is out, sends nothing', () => {
    const a = pick(APPROVALS, A2);
    const act = { onApprove: vi.fn(() => new Promise<void>(() => {})), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={[]} urgent={[a]} act={act} go={vi.fn()} onRetry={vi.fn()} />);
    const deny = screen.getByRole('button', { name: '拒绝' });
    fireEvent.keyDown(deny, { key: 'Escape', isComposing: true });
    expect(act.onApprove).not.toHaveBeenCalled();
    fireEvent.click(deny);
    fireEvent.keyDown(deny, { key: 'Escape' });
    expect(act.onApprove.mock.calls).toEqual([[a, 'deny']]);
  });
});

it('with the plug-ins off the home reads nothing of the user’s work', async () => {
  setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), false])));
  const request = vi.spyOn(getBridge().agentd, 'request');
  await mountRead();
  const paths = request.mock.calls.map(([, path]) => path.split('?')[0]);
  expect(paths).not.toContain('/agent/snapshot');
});

describe('功能 among the main pages', () => {
  const inGroup = (group: string, name: string) => within(screen.getByRole('group', { name: group })).queryByRole('button', { name });

  it('stands on the left, and 任务 on the right only while one of its plug-ins is on', async () => {
    await mountRead();
    expect(inGroup('主要页面', '任务')).toBeNull();
    fireEvent.click(inGroup('工具', '任务')!);
    expect(window.location.hash).toMatch(/^#\/tasks/);
    cleanup();
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id === 'daily_brief'])));
    await mountRead();
    expect(inGroup('工具', '任务')).toBeNull();
    fireEvent.click(inGroup('主要页面', '功能')!);
    expect(window.location.hash).toMatch(/^#\/features/);
  });

  it('is marked until the user has seen the introduction of its page', async () => {
    const seen = vi.spyOn(getBridge().guide, 'state').mockResolvedValue({ seen: ['home'] });
    await mountRead();
    expect(inGroup('主要页面', '功能')!.getAttribute('aria-description')).toBe('有还没看过的功能');
    cleanup();
    seen.mockResolvedValue({ seen: ['home', 'features'] });
    await mountRead();
    expect(inGroup('主要页面', '功能')!.getAttribute('aria-description')).toBeNull();
  });
});

it('reads the app in front every 5 s and what she does once, then as agentd tells it, and says the backend is lost', async () => {
  const { app, agentd, feed } = getBridge();
  const snap = await app.runtime();
  let push = (_: typeof snap) => {};
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => ((push = cb), cb(snap), () => {}));
  const followers = new Set<{ event: (e: StreamEvent) => void; reload: () => void }>();
  vi.spyOn(feed, 'subscribe').mockImplementation((event, reload) => {
    const f = { event, reload };
    followers.add(f);
    return () => void followers.delete(f);
  });
  const real = agentd.request;
  let front = 'Figma';
  const presence = (await real<DesktopPresenceResponse>('GET', '/desktop/presence')).body!;
  let role: DesktopPresenceResponse['role'] = { ...presence.role, body: { activity: 'accompany', mood: 'low', mood_why: null } };
  const tell = (data: object) => act(() => {
    followers.forEach((f) => f.event({ event: 'presence', id: null, data: JSON.stringify(data) }));
    return vi.advanceTimersByTimeAsync(0);
  });
  let answer = async (): Promise<object> => ({ status: 200, body: { ...presence, role } });
  const asked: string[] = [];
  vi.spyOn(agentd, 'request').mockImplementation((async (method: 'GET', path: string, body?: unknown) => {
    asked.push(path);
    if (path === '/desktop/presence') return answer();
    const res = await real(method, path, body);
    if (!path.startsWith('/diag/state')) return res;
    const whole = res.body as DiagStateResponse;
    const context = { ...whole.context, window: { ...whole.context.window!, app: front } };
    return { ...res, body: path === '/diag/state' ? { ...whole, context } : { context } };
  }) as never);
  const reads = (path: string) => asked.filter((x) => x === path).length;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  mount();
  await act(() => vi.advanceTimersByTimeAsync(100));
  const card = () => document.querySelector('[data-stub="CharCard"]')!.textContent;
  expect(card()).toContain('Figma│陪你忙');
  expect(document.body.textContent).toContain(i18n.t('home:page.mood', { mood: '低落' }));
  // Her own frame, not the one of a character that has none.
  expect(document.querySelector<HTMLElement>('[data-stub="CharCard"] [data-framed] i')!.style.backgroundImage).not.toContain('default');
  front = 'Blender';
  await tell({ ...presence, role: { ...role, state: 'running_tool', tool: 'web' } });
  expect(card()).toContain('Figma│上网查资料中');
  // The feed's replay blanks the older ones.
  await tell({ seq: 3 });
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(card()).toContain('Blender│上网查资料中');
  expect([reads('/desktop/presence'), reads('/diag/state'), reads('/diag/state?block=context')]).toEqual([1, 0, 3]);
  // Events were lost: it is read again.
  role = { ...role, body: { ...role.body, activity: null } };
  await act(async () => followers.forEach((f) => f.reload()));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(card()).not.toContain('│');
  // A read on its way is older than what agentd tells meanwhile.
  const waiting: Array<(r: object) => void> = [];
  answer = () => new Promise((done) => waiting.push(done));
  await act(async () => followers.forEach((f) => f.reload()));
  await tell({ ...presence, role: { ...role, state: 'running_tool', tool: 'web' } });
  waiting.splice(0).forEach((done) => done({ status: 200, body: { ...presence, role } }));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(card()).toContain('上网查资料中');
  // Another character's activity is not hers, nor is the last one heard hers once agentd is gone.
  act(() => push({ ...snap, character: { ...snap.character, current: 'another' } }));
  expect(card()).not.toContain('上网查资料中');
  act(() => push(snap));
  expect(card()).toContain('上网查资料中');
  act(() => push({ ...snap, visibility: { hidden: true } }));
  expect(card()).not.toMatch(/上网查资料中|Blender/);
  const before = reads('/diag/state?block=context');
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(reads('/diag/state?block=context')).toBe(before);
  waiting.forEach((done) => done({ status: 0, body: null, error: { code: 'offline' } }));
  act(() => push({ ...snap, agentd_connection: 'offline' }));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(card()).not.toContain('上网查资料中');
  expect(screen.getByRole('group', { name: '组件状态' }).textContent).toContain(i18n.t('home:status.conn.lost'));
  // Back again, what changed meanwhile is read.
  answer = async () => ({ status: 200, body: { ...presence, role } });
  act(() => push(snap));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(card()).not.toContain('│');
  vi.useRealTimers();
});

it('neither reads nor names the app in front while 屏幕感知 is off', async () => {
  setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), false])));
  const request = vi.spyOn(getBridge().agentd, 'request');
  await mountRead();
  expect(request.mock.calls.filter(([, path]) => path.startsWith('/diag/state'))).toEqual([]);
});

describe('home quit', () => {
  it('quits only after 退出 in its confirm, and 取消 keeps the app', async () => {
    mount();
    const action = vi.spyOn(getBridge().app, 'action');
    const key = await screen.findByRole('button', { name: '退出 Agentic Complex' });
    await act(async () => void fireEvent.click(key));
    const dialog = screen.getByRole('dialog', { name: '退出 Agentic Complex' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '取消' })));
    expect(screen.queryByRole('dialog', { name: '退出 Agentic Complex' })).toBeNull();
    expect(action).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(key));
    await act(async () => void fireEvent.click(within(screen.getByRole('dialog', { name: '退出 Agentic Complex' })).getByRole('button', { name: '退出' })));
    expect(action).toHaveBeenCalledWith('quit');
  });
});

describe('home update check', () => {
  it('asks the network only once a settings read of this visit says 自动检查更新 is on', async () => {
    const bridge = getBridge();
    const snapshot = await bridge.settings.read();
    const request = vi.spyOn(bridge.agentd, 'request');
    const syncs = () => request.mock.calls.filter(([, path]) => path === '/release-mail/sync').map(([, , body]) => (body as { source: string }).source);
    const visit = async (update: boolean) => {
      let answer = () => {};
      vi.spyOn(bridge.settings, 'read').mockReturnValue(new Promise((resolve) => {
        answer = () => resolve({ ...snapshot, saved: { ...snapshot.saved, update } });
      }));
      const client = createQueryClient();
      // As an earlier visit left it.
      client.setQueryData(['settings', 'saved'], { ...snapshot, saved: { ...snapshot.saved, update: true } });
      mount(client);
      await screen.findByRole('button', { name: '退出 Agentic Complex' });
      expect(syncs()).toEqual([]);
      await act(async () => answer());
      await vi.waitFor(() => expect(client.isFetching({ queryKey: ['settings', 'saved'] })).toBe(0));
    };
    await visit(false);
    expect(syncs()).toEqual([]);
    cleanup();
    await visit(true);
    await vi.waitFor(() => expect(syncs().sort()).toEqual(['notices', 'releases']));
  });
});

describe('home character card', () => {
  it('names her while what she does cannot be read, and says the page\'s name while the roster cannot', async () => {
    const bridge = getBridge();
    const her = (await bridge.character.list()).find((c) => c.active)!;
    const real = bridge.agentd.request;
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) => (path === '/diag/state' ? Promise.resolve({ status: 500, body: null, error: { code: 'internal' } }) : real(method, path, body)));
    await mountRead();
    expect(screen.getByRole('button', { name: new RegExp(her.name) })).toBeTruthy();
    cleanup();
    vi.spyOn(bridge.character, 'list').mockRejectedValue({ code: 'failed' });
    await mountRead();
    expect(screen.getByRole('button', { name: '退出 Agentic Complex' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: new RegExp(her.name) })).toBeNull();
    expect(document.querySelector('[data-stub="CharCard"]')?.textContent).toContain(i18n.t('common:nav.operator'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it('names a config.json that could not be read, with the key that opens it, in place of 语音检查中', async () => {
  const { app } = getBridge();
  const snap = await app.runtime();
  vi.spyOn(app, 'onRuntime').mockImplementation((cb) => (cb({ ...snap, config_error: 'JSON 无效', tts: { ...snap.tts, state: 'unknown', reason: null } }), () => {}));
  const action = vi.spyOn(app, 'action').mockResolvedValue(undefined as never);
  await mountRead();
  const bar = screen.getByRole('alert');
  expect(bar.textContent).toContain('配置文件读取失败');
  expect(bar.textContent).toContain('JSON 无效');
  fireEvent.click(within(bar).getByRole('button', { name: '打开配置文件' }));
  expect(action).toHaveBeenCalledWith('open_config');
  expect(screen.getByRole('group', { name: '组件状态' }).textContent).toMatch(/语音[^\u4e00-\u9fff]*未运行/);
});

describe('home status row', () => {
  it('says at once that agentd refused the shell or was lost, and that it is back', async () => {
    const { app } = getBridge();
    const snap = await app.runtime();
    const listeners = new Set<(s: typeof snap) => void>();
    vi.spyOn(app, 'onRuntime').mockImplementation((cb) => (listeners.add(cb), cb(snap), () => listeners.delete(cb)));
    await mountRead();
    const text = () => screen.getByRole('group', { name: '组件状态' }).textContent;
    const at = (agentd_connection: typeof snap.agentd_connection) => act(() => listeners.forEach((cb) => cb({ ...snap, agentd_connection })));
    at('unauthorized');
    expect(text()).toContain(i18n.t('home:status.conn.refused'));
    at('offline');
    expect(text()).toContain(i18n.t('home:status.conn.lost'));
    at('connected');
    expect(text()).not.toContain(i18n.t('home:status.conn.lost'));
    const mute = (muted: boolean) => act(() => listeners.forEach((cb) => cb({ ...snap, tts: { state: 'off', reason: 'breeze_model_absent', muted } })));
    mute(true);
    expect(text()).toContain(i18n.t('onboarding:voice.textOnly'));
    mute(false);
    expect(text()).not.toContain(i18n.t('onboarding:voice.textOnly'));
  });

  it('says whether she watches the screen, until when 免打扰 pauses it, and that 屏幕感知 is off; its tab opens that switch', async () => {
    const desktop = getBridge().desktop;
    const real = desktop.onState.bind(desktop);
    const pushes = new Set<(patch: Partial<DesktopState>) => void>();
    const until = Date.now() + 30 * 60_000;
    vi.spyOn(desktop, 'onState').mockImplementation((cb) => real((s) => {
      pushes.add((patch) => cb({ ...s, ...patch }));
      cb({ ...s, quiet: true, quietUntil: until });
    }));
    const as = (patch: Partial<DesktopState>) => act(() => pushes.forEach((push) => push(patch)));
    await mountRead();
    // Its row alone: a search of the whole page by role is slow.
    const row = within(document.querySelector<HTMLElement>('[role="group"][aria-label="组件状态"]')!);
    const cell = () => row.getByRole('button', { name: /^屏幕感知/ });
    expect(cell().textContent).toBe(`屏幕感知暂停到 ${formatClock(until)}`);
    fireEvent.click(cell());
    expect(window.location.hash).toBe('#/features?item=plugins.screen_awareness&focus=set-plugins.screen_awareness');
    as({ quiet: true, quietUntil: null });
    expect(cell().textContent).toBe('屏幕感知已暂停');
    as({ quiet: false, quietUntil: null, hidden: true });
    expect(cell().textContent).toBe('屏幕感知已暂停');
    as({ quiet: false, quietUntil: null });
    expect(cell().title).toBe('在看');
    act(() => setPlugins({ 'plugins.screen_awareness': false }));
    expect(cell().textContent).toBe('屏幕感知已关闭');
  });
});
