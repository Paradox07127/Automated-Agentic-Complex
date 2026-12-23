import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type DesktopState } from '../../src/bridge';
import type { ReleaseMailResponse } from '../../src/bridge/agentd-routes.generated';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { createQueryClient } from '../../src/data/queryClient';
import { RELEASE_MAIL_KEY } from '../../src/data/releaseMail';
import { runtimeKey } from '../../src/data/runtime';
import { BUILTIN_NOTICES } from '../../src/features/codex/notices';
import { OPEN_HELP } from '../../src/features/help';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A2, A3 } from '../../src/mock/fixtures/ids';
import i18next from '../../src/i18n';
import { Counters } from '../../src/pages/home/Cards';
import { Disc } from '../../src/pages/home/Disc';
import { HomePage } from '../../src/pages/home/Page';
import { readNote } from '../../src/pages/inbox/notes';
import { RIGHT, rightBlock } from '../../src/pages/home/rightKeys';
import { setDevMode } from '../../src/shell/devMode';
import { LIFELONG } from '../../src/ui/lifelong';
import { setPlugins, type PluginState } from '../../src/shell/plugins';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { pluginBlock } from '../../src/shell/switches';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { NewsBanner } from '../../src/ui/game';
import { pluginsOn, pluginsReset } from './plugins';

vi.mock('../../src/pages/inbox/notes', async (original) => {
  const real = await original<typeof import('../../src/pages/inbox/notes')>();
  return { ...real, readNote: vi.fn(real.readNote) };
});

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

function mount(search = '', still = true, client = createQueryClient()) {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=${still ? 1 : 0}${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

/** `mount` with every fake bridge read answered: they settle on promises and react-query's zero-delay timers, which a
 *  fake clock runs at once. Timers the page armed meanwhile (banner turn, clock) are dropped. */
async function mountRead(search = '') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const client = mount(search);
    await act(() => vi.advanceTimersByTimeAsync(100));
    return client;
  } finally {
    vi.useRealTimers();
  }
}

/** The overview's reads the home page made for 待处理, 在做 and the today card. */
const TODAY_READS = ['/agent/snapshot', '/sessions', '/agent/runs', '/trace/turns', '/day/segments', '/episodes', '/trace/decisions'];

describe('home disc', () => {
  it('mounts fresh buttons for a new first request, so a press begun on A never approves B', () => {
    const a = pick(APPROVALS, A2);
    const b = { ...pick(APPROVALS, A3), dangerous: false };
    const act = { onApprove: vi.fn(async () => {}), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    const props = { title: '圆盘', her: null, act, go: vi.fn() };
    const { rerender } = render(<Disc {...props} urgent={[a]} />);
    const approve = screen.getByRole('button', { name: '批准' });
    fireEvent.pointerDown(approve);
    fireEvent.mouseDown(approve);
    rerender(<Disc {...props} urgent={[b]} />);
    fireEvent.click(approve);
    expect(act.onApprove).not.toHaveBeenCalledWith(b, expect.anything());
  });

  it('sends one decision per request while its reply is out', () => {
    const a = pick(APPROVALS, A2);
    const act = { onApprove: vi.fn(() => new Promise<void>(() => {})), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={null} urgent={[a]} act={act} go={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(act.onApprove).toHaveBeenCalledTimes(1);
  });

  it('denies an approval on Esc from any of its buttons, as every approval surface does', () => {
    const a = { ...pick(APPROVALS, A2), dangerous: false };
    const act = { onApprove: vi.fn(async () => {}), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" her={null} urgent={[a]} act={act} go={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: '详情' }), { key: 'Escape' });
    expect(act.onApprove).toHaveBeenCalledExactlyOnceWith(a, 'deny');
  });
});

describe('home right keys', () => {
  const all = Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as PluginState;
  const key = (id: string) => RIGHT.find((k) => k.id === id)!;

  it('mark 舞蹈 已关闭 while 舞蹈 is off, as ⌘K does', () => {
    expect(rightBlock(key('mmd'), { ...all, dance: false })).toEqual(pluginBlock('dance', { ...all, dance: false }));
    expect(rightBlock(key('mmd'), all)).toBeUndefined();
  });

  it('mark 时间 已关闭 while 屏幕感知 is off, its apps column being empty then', () => {
    const plugins = { ...all, screen_awareness: false };
    expect(rightBlock(key('time'), plugins)).toEqual(pluginBlock('screen_awareness', plugins));
    expect(rightBlock(key('time'), { ...plugins, daily_brief: false })).toEqual(pluginBlock('daily_brief', { ...plugins, daily_brief: false }));
    expect(rightBlock(key('time'), all)).toBeUndefined();
  });
});

describe('home banner turning', () => {
  /** Element.animate as the compositor runs it: each animation made, the element it plays on, and whether it was cancelled. */
  function fakeAnimate() {
    const made: Array<{ el: Element; opts: KeyframeAnimationOptions; a: Animation; cancelled: boolean }> = [];
    Element.prototype.animate = function (this: Element, _frames: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
      const m = { el: this, opts: opts as KeyframeAnimationOptions, a: null as unknown as Animation, cancelled: false };
      m.a = { id: m.opts.id ?? '', currentTime: 0, play() {}, pause() {}, cancel: () => void (m.cancelled = true), finished: new Promise(() => {}) } as unknown as Animation;
      made.push(m);
      return m.a;
    };
    return { live: () => made.filter((m) => !m.cancelled) };
  }
  const items = (first = vi.fn(), second = vi.fn()) => [
    { kind: '提醒', title: '交房租', at: '09:00', go: first },
    { kind: '交付', title: '周报', at: '10:00', go: second },
  ];
  const banner = () => screen.getByRole('button', { name: /^(公告|提醒|交付)：/ });

  afterEach(() => {
    vi.useRealTimers();
    delete (Element.prototype as Partial<Element>).animate;
  });

  it('turns by animations the compositor runs, so a banner left alone changes nothing in the page', () => {
    vi.useFakeTimers();
    const fake = fakeAnimate();
    const { container } = render(<NewsBanner box={{ width: 300, height: 80 }} items={items()} />);
    const changes: MutationRecord[] = [];
    const seen = new MutationObserver((r) => changes.push(...r));
    seen.observe(container, { subtree: true, childList: true, attributes: true, characterData: true });
    act(() => vi.advanceTimersByTime(6500));
    act(() => vi.advanceTimersByTime(6500));
    changes.push(...seen.takeRecords());
    expect(changes).toEqual([]);
    const live = fake.live();
    expect(live.map((m) => m.el.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('交房租'), expect.stringContaining('周报')]));
    for (const m of live) expect(m.opts).toMatchObject({ id: LIFELONG, duration: 12_000, iterations: Infinity });
  });

  it('stops on the item under a press, so the click opens the item pressed; the full wait starts again once it is let go', () => {
    const fake = fakeAnimate();
    const first = vi.fn();
    const second = vi.fn();
    render(<NewsBanner box={{ width: 300, height: 80 }} items={items(first, second)} />);
    for (const m of fake.live()) m.a.currentTime = 6500;
    fireEvent.pointerDown(banner());
    expect(fake.live()).toEqual([]);
    fireEvent.click(banner());
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(banner().getAttribute('aria-label')).toMatch(/^交付：/);
    fireEvent.pointerUp(banner());
    expect(fake.live().map((m) => m.a.currentTime)).toEqual(fake.live().map(() => 6000));
  });

  it('keeps the item playing when a new one arrives in front', () => {
    const fake = fakeAnimate();
    const box = { width: 300, height: 80 };
    const [a, b] = items();
    const { rerender } = render(<NewsBanner box={box} items={[a!, b!]} />);
    for (const m of fake.live()) m.a.currentTime = 6500;
    rerender(<NewsBanner box={box} items={[{ kind: '公告', title: '新版本', at: '11:00', go: vi.fn() }, a!, b!]} />);
    expect(fake.live().map((m) => m.a.currentTime)).toEqual(fake.live().map(() => 12_000));
    expect(banner().getAttribute('aria-label')).toMatch(/^交付：/);
  });

  it('keeps turning when the page renders the same items again, as the console does on each state push', () => {
    const fake = fakeAnimate();
    const box = { width: 300, height: 80 };
    const { rerender } = render(<NewsBanner box={box} items={items()} />);
    const started = fake.live();
    for (const m of started) m.a.currentTime = 9000;
    rerender(<NewsBanner box={box} items={items()} />);
    expect(fake.live().map((m) => m.a.currentTime)).toEqual(started.map(() => 9000));
    expect(fake.live()).toEqual(started);
  });
});

describe('home clock', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (Element.prototype as Partial<Element>).animate;
  });

  it('keeps its rows and the strip where they are when a snapshot reread brings a new time in the same minute', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 22, 10, 0, 20) });
    let writes = 0;
    let at: number | null = 0;
    Element.prototype.animate = function () {
      return {
        get currentTime() {
          return at;
        },
        set currentTime(v: number | null) {
          writes++;
          at = v;
        },
        cancel() {},
      } as unknown as Animation;
    };
    const box = { left: 0, top: 0, width: 160, height: 32 };
    const base = Date.now();
    const { rerender } = render(<Counters box={box} now={base} still={false} />);
    expect(at).toBe(20_000);
    writes = 0;
    const t = vi.spyOn(i18next, 't');
    rerender(<Counters box={box} now={base + 1} still={false} />);
    expect(writes).toBe(0);
    expect(t.mock.calls.filter(([k]) => k === 'home:cards.date')).toEqual([]);
    rerender(<Counters box={box} now={base + 2000} still={false} />);
    expect(at).toBe(22_000);
  });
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

  it('keeps the dialog usable when quitting fails', async () => {
    mount();
    vi.spyOn(getBridge().app, 'action').mockRejectedValueOnce(new Error('not_implemented'));
    const key = await screen.findByRole('button', { name: '退出 Agentic Complex' });
    await act(async () => void fireEvent.click(key));
    const dialog = screen.getByRole('dialog', { name: '退出 Agentic Complex' });
    const confirm = within(dialog).getByRole('button', { name: '退出' });
    await act(async () => void fireEvent.click(confirm));
    expect(confirm).toHaveProperty('disabled', false);
  });
});

describe('home with the plug-ins at their defaults', () => {
  beforeEach(() => {
    pluginsReset();
    setDevMode(false);
  });

  it('sends none of the today reads with 日报与简报 off, and 后台 reads /health, not them', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    const paths: string[] = [];
    // As agentd: a plug-in's routes answer 409 plugin_off while it is off; /agent/snapshot stands for the overview's reads.
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      paths.push(path.split('?')[0]!);
      return (TODAY_READS.includes(path.split('?')[0]!) ? { status: 409, body: { error: 'plugin_off' } } : await real(method, path, body)) as never;
    });
    mount();
    const status = await screen.findByRole('group', { name: '组件状态' });
    await vi.waitFor(() => expect(status.textContent).toMatch(/^后台运行中/));
    expect(paths).toContain('/health');
    expect(paths.filter((p) => TODAY_READS.includes(p))).toEqual([]);
    expect(within(status).queryByText('读取失败')).toBeNull();
  });

  it('with 派发任务与定时任务 on and 每日简报 off the disc lands on /tasks with the item picked, a banner reminder on the 每日简报 switch, and the 提醒 key is left out', async () => {
    pluginsOn('personal_agent');
    await mountRead();
    const disc = await screen.findByRole('region', { name: '待处理' });
    const first = within(disc).getByRole('group', { name: /^(审批|提问|复核)：/ });
    fireEvent.click(within(first).getAllByRole('button')[0]!);
    expect(window.location.hash).toMatch(/^#\/tasks\?tab=run&sel=[^&]+/);
    window.location.hash = '';
    fireEvent.click(within(disc).getByRole('button', { name: /^待处理 \d+ 项$/ }));
    expect(window.location.hash).toMatch(/^#\/tasks\??$/);
    window.location.hash = '';
    fireEvent.click(screen.getByRole('button', { name: /^提醒：.+ \S+$/ }));
    expect(window.location.hash).toBe('#/features?item=plugins.daily_brief&focus=set-plugins.daily_brief');
    expect(screen.queryByRole('button', { name: '提醒' })).toBeNull();
  });
});

describe('home current app', () => {
  it('names an excluded foreground app in words, not as agentd’s <hidden> mark', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = (await real(method, path, body)) as { status: number; body: { context?: { window?: { app: string } } } };
      if (path.split('?')[0] === '/diag/state' && r.body.context?.window) r.body.context.window.app = '<hidden>';
      return r as never;
    });
    mount();
    expect((await screen.findByTitle(/当前应用：/, undefined, { timeout: 5000 })).textContent).toMatch(/^当前应用：已排除的应用/);
    expect(screen.queryByText(/<hidden>/)).toBeNull();
  });
});

describe('home update check', () => {
  it('asks the network only once a settings read of this visit says 自动检查更新 is on', async () => {
    const bridge = getBridge();
    const snapshot = await bridge.settings.read();
    const request = vi.spyOn(bridge.agentd, 'request');
    const syncs = () => request.mock.calls.map(([, path]) => path).filter((path) => path === '/release-mail/sync' || path === '/codex/sync');
    const visit = async (update: boolean) => {
      let answer = () => {};
      vi.spyOn(bridge.settings, 'read').mockReturnValue(new Promise((resolve) => {
        answer = () => resolve({ ...snapshot, saved: { ...snapshot.saved, update } });
      }));
      const client = createQueryClient();
      // As an earlier visit left it.
      client.setQueryData(['saved-settings'], { ...snapshot.saved, update: true });
      mount('', true, client);
      await screen.findByRole('button', { name: '退出 Agentic Complex' });
      expect(syncs()).toEqual([]);
      await act(async () => answer());
      await vi.waitFor(() => expect(client.isFetching({ queryKey: ['saved-settings'] })).toBe(0));
    };
    await visit(false);
    expect(syncs()).toEqual([]);
    cleanup();
    await visit(true);
    await vi.waitFor(() => expect(syncs().sort()).toEqual(['/codex/sync', '/release-mail/sync']));
  });
});

describe('home banner with no reminder or delivery', () => {
  beforeEach(() => pluginsReset());

  it('stays with every plug-in off: the unread notice and mail it names open, and once read it says there is nothing new', async () => {
    const client = await mountRead();
    const newest = BUILTIN_NOTICES[0]!;
    const opened = vi.fn();
    window.addEventListener(OPEN_HELP, opened);
    fireEvent.click(screen.getByRole('button', { name: `公告：${newest.title} 2026/12/20` }));
    window.removeEventListener(OPEN_HELP, opened);
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ tab: 'notice', noticeId: newest.id });
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    fireEvent.click(screen.getByRole('button', { name: /^信箱：.+ 2026\/10\/28$/ }));
    expect(window.location.hash).toBe('#/inbox?sel=v0.2.0-20261028.41230');
    act(() => {
      client.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => old && { ...old, read: [...old.releases.map((r) => `release:${r.tag}`), ...BUILTIN_NOTICES.map((n) => `notice:${n.id}`)] });
    });
    expect(await screen.findByRole('button', { name: '没有新消息' })).toHaveProperty('disabled', true);
  });

  it('reads the release note it names once, not again on each render of the page', async () => {
    const client = await mountRead();
    const reads = vi.mocked(readNote).mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    act(() => {
      client.setQueryData<ReleaseMailResponse>(RELEASE_MAIL_KEY, (old) => old && { ...old, read: [...old.read, `notice:${BUILTIN_NOTICES[0]!.id}`] });
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(vi.mocked(readNote).mock.calls.length).toBe(reads);
  });
});

describe('home status row', () => {
  it('says whether she watches the screen, until when a pause holds, and that 屏幕感知 is off; its tab opens that switch', async () => {
    const desktop = getBridge().desktop;
    const real = desktop.onState.bind(desktop);
    const onState = vi.spyOn(desktop, 'onState');
    const as = (patch: Partial<DesktopState>) => onState.mockImplementation((cb) => real((s) => cb({ ...s, ...patch })));
    const cell = () => within(screen.getByRole('group', { name: '组件状态' })).getByRole('button', { name: /^屏幕感知/ });
    const until = Date.now() + 30 * 60_000;
    as({ pausedUntil: until, meeting: false });
    await mountRead();
    expect(cell().textContent).toBe(`屏幕感知暂停到 ${formatClock(until)}`);
    fireEvent.click(cell());
    expect(window.location.hash).toBe('#/features?item=plugins.screen_awareness&focus=set-plugins.screen_awareness');
    cleanup();
    as({ pausedUntil: null, meeting: true });
    await mountRead();
    expect(cell().textContent).toBe('屏幕感知已暂停');
    cleanup();
    as({ pausedUntil: null, meeting: false });
    await mountRead();
    expect(cell().title).toBe('在看');
    cleanup();
    setPlugins({ 'plugins.screen_awareness': false });
    await mountRead();
    expect(cell().textContent).toBe('屏幕感知已关闭');
  });

  it('says she is hidden, not running or stopped, while the user has hidden her', async () => {
    await getBridge().avatar.setVisible(false);
    try {
      await mountRead();
      const row = screen.getByRole('group', { name: '组件状态' });
      expect(row.textContent).toContain('角色已隐藏');
      expect(row.textContent).not.toMatch(/角色(运行中|未运行)/);
    } finally {
      await getBridge().avatar.setVisible(true);
    }
  });

  it('while she is hidden, her card says so too and her status tab opens her page, where she is shown again', async () => {
    await getBridge().avatar.setVisible(false);
    try {
      await mountRead();
      const card = screen.getByRole('button', { name: /^角色：/ });
      expect(card.textContent).toContain('已隐藏');
      fireEvent.click(within(screen.getByRole('group', { name: '组件状态' })).getByRole('button', { name: /^角色已隐藏/ }));
      expect(window.location.hash).toBe('#/character?');
    } finally {
      await getBridge().avatar.setVisible(true);
    }
  });

  it('gives her card a 显示角色 key while she is hidden, which shows her as her page does, and none while she is shown', async () => {
    const avatar = getBridge().avatar;
    await avatar.setVisible(false);
    const show = vi.spyOn(avatar, 'setVisible');
    try {
      await mountRead();
      fireEvent.click(screen.getByRole('button', { name: '显示角色' }));
      expect(show).toHaveBeenCalledWith(true);
    } finally {
      await avatar.setVisible(true);
    }
    cleanup();
    await mountRead();
    expect(screen.queryByRole('button', { name: '显示角色' })).toBeNull();
  });

  it('puts the AI engine first, with why chat cannot run and a way to 设置 › AI 引擎, only while the chat route is not ready', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let chat: { ready: boolean; error: string | null } = { ready: false, error: 'native_login_required' };
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = (await real(method, path, body)) as { status: number; body: { routes?: Record<string, object> } };
      if (path.split('?')[0] === '/character/runtime' && r.body.routes) r.body = { ...r.body, routes: { ...r.body.routes, chat: { ...r.body.routes.chat, ...chat } } };
      return r as never;
    });
    const row = () => screen.getByRole('group', { name: '组件状态' });
    await mountRead();
    const cell = within(row()).getAllByRole('button')[0]!;
    expect(cell.textContent).toBe('AI 引擎未登录');
    expect(cell.hasAttribute('data-failed')).toBe(true);
    fireEvent.click(cell);
    expect(window.location.hash).toMatch(/^#\/settings\?/);
    expect(new URLSearchParams(window.location.hash.split('?')[1]).get('group')).toBe('kernel');
    cleanup();
    chat = { ready: true, error: null };
    await mountRead();
    expect(row().textContent).not.toContain('AI 引擎');
    cleanup();
    // With chat off, another page's read of the shared entry still says plugin_off.
    chat = { ready: false, error: 'plugin_off' };
    setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
    const client = createQueryClient();
    client.setQueryData(runtimeKey(), (await bridge.agentd.request('GET', '/character/runtime')).body);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      mount('', true, client);
      await act(() => vi.advanceTimersByTimeAsync(100));
    } finally {
      vi.useRealTimers();
    }
    expect(row().textContent).not.toContain('AI 引擎');
  });
});

describe('home after a character switch', () => {
  it('names the character a switch made outside the home page once the shell reports it done', async () => {
    const b = getBridge();
    const pushes: Array<(s: RuntimeSnapshot) => void> = [];
    vi.spyOn(b.app, 'onRuntime').mockImplementation((cb) => {
      pushes.push(cb);
      return () => {};
    });
    const client = mount();
    rereadOnCharacterSwitch(client, (cb) => b.app.onRuntime(cb));
    const push = (s: RuntimeSnapshot) => act(() => pushes.forEach((cb) => cb(s)));
    await screen.findByRole('button', { name: '角色：祀' });
    const before = await b.app.runtime();
    push({ ...before, character: { ...before.character, switching: true } });
    try {
      expect((await b.character.switchTo('voice_a')).ok).toBe(true);
      push(await b.app.runtime());
      expect(await screen.findByRole('button', { name: '角色：佩丽卡' })).toBeTruthy();
    } finally {
      await b.character.switchTo('si');
    }
  });
});

describe('home stage fit', () => {
  /** The watch face's scale in a page `w`×`h` px; the face is drawn 960×540. */
  async function scaleAt(w: number, h: number) {
    cleanup();
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(w);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(h);
    mount();
    const k = () => [...document.querySelectorAll<HTMLElement>('[style]')].map((el) => el.style.getPropertyValue('--k')).find(Boolean);
    await waitFor(() => expect(k()).toBeTruthy());
    return Number(k());
  }

  it('keeps its scale from the smallest usual window up', async () => {
    expect(await scaleAt(900, 600)).toBe(0.925);
    expect(await scaleAt(1385, 770)).toBe(Math.round(((770 - 56) / 540) * 1000) / 1000);
  });

  it('shrinks to stay inside a window lower or narrower than 900×600, its bottom keys on screen and 关闭 below the drag strip', async () => {
    for (const [w, h] of [
      [900, 480],
      [800, 450],
    ] as const) {
      const k = await scaleAt(w, h);
      expect(Math.round(960 * k)).toBeLessThanOrEqual(w - 12);
      expect(Math.round(540 * k)).toBeLessThanOrEqual(h - 56);
    }
  });
});
