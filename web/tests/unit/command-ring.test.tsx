import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopAnchor, DesktopCommand, DesktopState, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { CmdRoot } from '../../src/surfaces/desktop/CmdRoot';
import type { AvatarAction } from '../../src/bridge';
import { AGENTD_ROUTES } from '../../src/bridge/agentd-routes.generated';
import { NOW } from '../../src/mock/fixtures/clock';
import { route as chatRoute } from '../../src/pages/chat/route';
import { actionItems, danceItems, placeItems, playItems, poseItems, quietItems, viewItems, wheelItems, type CmdItem } from '../../src/surfaces/desktop/cmd/actions';
import { CommandRing } from '../../src/surfaces/desktop/cmd/ring/CommandRing';
import { runCmdAction, type RunItem } from '../../src/surfaces/desktop/cmd/ring/run';
import { stubMatchMedia } from './mediaStub';
import { isDisabled } from './dom';

// Her wheel and its action table on `stack.html#/cmd`, and 快速输入, which moved under the bubble
// (`#/bubble`); also the stack wheel and in-place input assertions taken off the stack page (stack-role-cards,
// stack-reminders and cross-page-reads), moved here.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

function stackBridge(): AgenticComplexBridge {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return bridge;
}

function mount(hash: string) {
  window.location.hash = hash;
  const client = createQueryClient();
  return render(
    <QueryClientProvider client={client}>
      {hash.startsWith('#/bubble') ? <BubbleRoot /> : <CmdRoot />}
    </QueryClientProvider>,
  );
}

const STATE: DesktopState = {
  hidden: false,
  freeRoam: false,
  quietUntil: null,
  dock: { open: false, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' },
  characters: [
    { id: 'voice_a', name: '示例甲' },
    { id: 'cedar', name: '示例丙' },
  ],
  screens: [{ id: '1', name: '内建显示器', current: true }],
  hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  plugins: ['light_ai', 'screen_reading', 'dance'],
};

/** A slot that runs, as RingSlot hands it on; 免打扰, 展示, 动作, 位置与大小, 玩法, 舞蹈 and 姿态 open a level, 自定义时长 its card. */
const runs = (i: CmdItem | null | undefined): RunItem => {
  if (!i || i.id === 'play' || i.id === 'quiet' || i.id === 'view' || i.id === 'place' || i.id === 'actions' || i.id === 'dances' || i.id === 'poses' || i.id === 'quietCustom') throw new Error(`${i?.id ?? 'an empty slot'} does not run`);
  return { ...i, id: i.id };
};

const item = (id: CmdItem['id'], s: DesktopState | null = STATE): RunItem =>
  runs([...wheelItems(s), ...viewItems(s), ...placeItems(s), ...actionItems(s, [], []), ...playItems(s)].find((i) => i?.id === id));

/** The paths of the PUTs to agentd's observation routes a request spy saw. */
const observationWrites = (request: { mock: { calls: unknown[][] } }) =>
  request.mock.calls.filter((c) => c[0] === 'PUT' && String(c[1]).startsWith('/observation')).map((c) => c[1]);

/** The cmd page with her wheel opened by a right click on `state`: `command` sends the shell's commands, `push` a new desktop state. */
async function wheelOn(state: DesktopState) {
  const bridge = stackBridge();
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    cb(state);
    return () => {};
  });
  const listeners = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  });
  const command = (c: DesktopCommand) => flush(async () => listeners.forEach((cb) => cb(c)));
  const push = (s: DesktopState) => flush(async () => send(s));
  mount('#/cmd?still=1');
  await command({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
  await screen.findByRole('menu', { name: '角色的轮盘' });
  return { bridge, command, push };
}

const dance = (id: string, label: string, durationS = 252): AvatarAction => ({ id, label, enabled: true, section: 'mmd', durationS, playable: true });
const DANCES: AvatarAction[] = [
  { id: 'receive_gift', label: '收礼', enabled: true },
  dance('mmd_jile', '极乐净土'),
  dance('mmd_love', '恋爱循环（完整版）', 252),
  dance('mmd_lamb', 'Lamb.'),
  dance('mmd_hibana', 'ヒバナ'),
  dance('mmd_e', '舞五'),
  dance('mmd_f', '舞六'),
  dance('mmd_g', '舞七'),
];
const POSES: NonNullable<DesktopState['poses']> = {
  slots: [
    { title: '站', id: 'pose_stand', reason: null },
    { title: '叉腰', id: 'pose_akimbo', reason: null },
    { title: '坐', id: 'pose_sit', reason: null },
    { title: '坐地', id: 'pose_floor', reason: null },
    { title: '躺', id: null, reason: '这个角色没有这个姿态的原作动作' },
  ],
  current: 'pose_sit',
};

describe('the action table', () => {
  it('with 舞蹈 off the wheel offers no dance, setlist or dance page', () => {
    expect(actionItems({ ...STATE, poses: POSES, plugins: ['light_ai'] }, ['mmd_jile'], DANCES).map((i) => i.id)).toEqual(['poses']);
    expect(playItems({ ...STATE, plugins: ['light_ai'] }).map((i) => i.id)).toEqual(['goGenerate', 'goMocap', 'goFeatures']);
  });

  it('玩法 keeps 动作生成 and 视频动捕 with their plug-ins off, greyed with where to turn them on', () => {
    const off = playItems({ ...STATE, plugins: ['light_ai'] });
    expect(off[0]).toMatchObject({ id: 'goGenerate', off: '已关闭：请在「功能」开启「动作生成」' });
    expect(off[1]).toMatchObject({ id: 'goMocap', off: '已关闭：请在「功能」开启「视频动捕」' });
    expect(wheelItems({ ...STATE, plugins: ['light_ai'] }).at(-1)).toMatchObject({ id: 'play', deeper: true });
    const on = playItems({ ...STATE, plugins: ['motion_generation', 'motion_capture'] });
    expect(on.find((i) => i.id === 'goGenerate')?.off).toBeUndefined();
    expect(on.find((i) => i.id === 'goMocap')?.off).toBeUndefined();
  });

  it('a dance her renderer cannot play is neither in 舞蹈 nor counted for 播放歌单, and the rest keep their place in the saved list', () => {
    const lost: AvatarAction = { ...dance('mmd_lost', '缺失舞'), missing: true, playable: false };
    const actions = [lost, ...DANCES.slice(0, 3)];
    expect(actionItems(STATE, ['mmd_lost'], actions)[1]).toMatchObject({ id: 'playlist', off: '演出列表为空，请先在舞蹈页添加舞蹈' });
    const level = danceItems(STATE, ['mmd_lost', 'mmd_jile'], actions);
    expect(level.map((i) => i?.label ?? null)).toEqual(['极乐净土', '恋爱循环（完整版）', null, null, null, null, null, '打开舞蹈页']);
    expect(level[0]).toMatchObject({ id: 'dance', start: 1 });
  });

  it('打开对话 shows the chat page\'s own icon, the one on 对话\'s key in the console and the main window', () => {
    const goChat = wheelItems({ ...STATE, plugins: ['light_ai'] }).find((i) => i?.id === 'goChat');
    expect(goChat?.icon).toBe(chatRoute.icon);
  });
});

describe('the wheel', () => {
  const center = { en: 'AGENTIC COMPLEX', name: '示例甲', desc: '待命' };
  /** A level whose 03, where 展示 sits on the level above, opens a level too. */
  const DEEPER_AT_03: (CmdItem | null)[] = [null, null, { id: 'poses', label: '姿态', icon: 'pin', deeper: true }, null, null, null, null, null];

  it('1–8 run their slot directly, a greyed slot does not run, esc closes', () => {
    const onRun = vi.fn();
    const onClose = vi.fn();
    const view = render(<CommandRing items={viewItems({ ...STATE, capture: false })} center={center} onRun={onRun} onClose={onClose} />);
    let wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    fireEvent.keyDown(wheel, { key: '3' });
    expect(onRun).not.toHaveBeenCalled();
    expect(wheel.textContent).toContain('当前画面暂不支持截图');
    view.unmount();
    render(<CommandRing items={wheelItems(STATE)} center={center} onRun={onRun} onClose={onClose} />);
    wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    fireEvent.keyDown(wheel, { key: '4' });
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'hide' }));
    fireEvent.keyDown(wheel, { key: '6' });
    expect(onRun).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'goChat' }));
    fireEvent.keyDown(wheel, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a release still on the slot whose rest opened the level picks nothing there; the pointer must leave it first', async () => {
    const onRun = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rest = (ms: number) => flush(() => vi.advanceTimersByTimeAsync(ms));
    const props = { center, onClose: () => {}, onRun };
    const view = render(<CommandRing {...props} items={wheelItems(STATE)} press={{ phase: 'move', x: 100, y: 0 }} />);
    await rest(350);
    const level2 = DEEPER_AT_03;
    view.rerender(<CommandRing {...props} items={level2} level="view" press={{ phase: 'move', x: 100, y: 0 }} />);
    view.rerender(<CommandRing {...props} items={level2} level="view" press={{ phase: 'up', x: 100, y: 0, ms: 900 }} />);
    expect(onRun.mock.calls.map((c) => c[0].id)).toEqual(['view']);
    expect(screen.getByRole('menu', { name: '角色的轮盘' })).toBeTruthy();
  });

  it('a rest armed before Esc goes back up opens nothing once the wait ends', async () => {
    const onRun = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rest = (ms: number) => flush(() => vi.advanceTimersByTimeAsync(ms));
    const level2 = DEEPER_AT_03;
    const props = { center, onClose: () => {}, onRun };
    const press = { phase: 'move', x: 100, y: 0 } as const;
    const view = render(<CommandRing {...props} items={level2} level="actions" onBack={() => {}} press={press} />);
    await rest(100);
    fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: 'Escape' });
    view.rerender(<CommandRing {...props} items={wheelItems(STATE)} press={press} />);
    await rest(350);
    expect(onRun).not.toHaveBeenCalled();
  });

  it('Enter on a slot that opened a level does not run the slot in its place on the new level; held keys do not repeat', () => {
    const onRun = vi.fn();
    const props = { center, onClose: () => {}, onRun };
    const view = render(<CommandRing {...props} items={wheelItems(STATE)} />);
    const wheel = () => screen.getByRole('menu', { name: '角色的轮盘' });
    fireEvent.keyDown(wheel(), { key: '4', repeat: true });
    for (let i = 0; i < 3; i++) fireEvent.keyDown(wheel(), { key: 'ArrowRight' });
    fireEvent.keyDown(wheel(), { key: 'Enter' });
    expect(onRun.mock.calls.map((c) => c[0].id)).toEqual(['view']);
    view.rerender(<CommandRing {...props} items={viewItems(STATE)} level="view" />);
    fireEvent.keyDown(wheel(), { key: 'Enter', repeat: true });
    fireEvent.keyDown(wheel(), { key: 'Enter' });
    expect(onRun.mock.calls.map((c) => c[0].id)).toEqual(['view']);
  });

  it('1 opens 动作 in place with her setlist; Esc goes back up; a dance plays her list from it and closes the panel', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue(DANCES);
    const get = vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: ['mmd_lamb', 'mmd_jile'], loop: 'one', speed: 1 });
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    const close = vi.spyOn(bridge.window, 'close');
    const who = (await bridge.character.list()).find((c) => c.active)!.id;
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    // The setlist read names the character the ring shows.
    expect(get.mock.calls.map(([c]) => c)).toContain(who);
    expect(get.mock.calls.every(([c]) => c === who)).toBe(true);
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await flush(async () => fireEvent.keyDown(wheel, { key: '1' }));
    expect(within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'))).toEqual(['1 舞蹈', '2 播放演出列表', '3 姿态']);
    expect(wheel.textContent).toContain('动作');
    await flush(async () => fireEvent.keyDown(wheel, { key: '1' }));
    expect(within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'))).toEqual(
      ['1 Lamb.', '2 极乐净土', '3 恋爱循环（完整版）', '4 ヒバナ', '5 舞五', '6 舞六', '7 舞七', '8 打开舞蹈页'],
    );
    expect(wheel.textContent).toContain('舞蹈');
    await flush(async () => fireEvent.keyDown(wheel, { key: 'Escape' }));
    expect(within(wheel).getByRole('menuitem', { name: '1 舞蹈' })).toBeTruthy();
    await flush(async () => fireEvent.keyDown(wheel, { key: 'Escape' }));
    expect(within(wheel).getByRole('menuitem', { name: '1 动作' })).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    await flush(async () => fireEvent.keyDown(wheel, { key: '1' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '1' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    expect(play).toHaveBeenCalledWith({ start: 1 });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it('结束协作 stops a share whose start is still waiting', async () => {
    const state: DesktopState = { ...STATE, plugins: ['screen_live', 'dance'] };
    const { bridge, command, push } = await wheelOn(state);
    let started = () => {};
    const action = vi.spyOn(bridge.desktop, 'action').mockImplementation((name, arg) =>
      name === 'collaborate' && arg === undefined ? new Promise<void>((r) => { started = r; }) : Promise.resolve());
    const press = (key: string) => flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key }));
    try {
      await press('8');
      await press('4');
      expect(action.mock.calls).toEqual([['collaborate']]);
      await push({ ...state, live: { on: false, scope: 'window', phase: 'starting', receiving: false, pending: 0, fps: 30, video: false, voice: false, ended: null } });
      await command({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
      expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '8 结束协作' })).toBeTruthy();
      await press('8');
      expect(action.mock.calls).toEqual([['collaborate'], ['collaborate', 'stop']]);
    } finally {
      await flush(async () => started());
    }
  });

  it('动作生成 and 视频动捕 greyed with their plug-in off open its switch on 功能 when picked', async () => {
    const { bridge, command } = await wheelOn({ ...STATE, plugins: ['light_ai', 'dance'] });
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    const press = (key: string) => flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key }));
    await press('8');
    expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '2 动作生成' }).getAttribute('aria-disabled')).toBe('true');
    await press('2');
    await waitFor(() => expect(openMain).toHaveBeenCalledTimes(1));
    expect(openMain.mock.calls[0]![0]).toMatch(/^\/features\?item=plugins\.motion_generation&focus=set-plugins\.motion_generation/);
    await command({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
    await press('8');
    await press('3');
    await waitFor(() => expect(openMain).toHaveBeenCalledTimes(2));
    expect(openMain.mock.calls[1]![0]).toMatch(/^\/features\?item=plugins\.motion_capture&focus=set-plugins\.motion_capture/);
  });
});

describe('wheel actions', () => {
  const ctx = (bridge: AgenticComplexBridge, state: DesktopState | null = STATE, now = 1_800_000_000_000) => ({ bridge, state, now: () => now });

  it('打牌 starts a game on the desktop table and opens no page; a game already on is left as it is', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    let game: unknown = null;
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path) =>
      Promise.resolve({ status: 200, body: (method === 'GET' && path === '/play/blackjack' ? { game } : { game: {} }) as never }));
    const cards = runs(playItems({ ...STATE, plugins: ['card_game'] }).find((i) => i.id === 'playCards'));
    expect(await runCmdAction(cards, ctx(bridge))).toEqual({ kind: 'close' });
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([['GET', '/play/blackjack'], ['POST', '/play/blackjack/start']]);
    request.mockClear();
    game = { phase: 'play' };
    expect(await runCmdAction(cards, ctx(bridge))).toEqual({ kind: 'close' });
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([['GET', '/play/blackjack']]);
    expect(openMain).not.toHaveBeenCalled();
  });

  it('结束免打扰 ends quiet, then 开会, whatever the snapshot it was picked on said', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    // Quiet gives back 开会 as it was before it: a snapshot of 开会 alone, or of quiet just ended, may hold either.
    for (const s of [{ ...STATE, meeting: true }, { ...STATE, quietUntil: NOW + 60_000, meeting: true }, { ...STATE, quietUntil: NOW - 1000, meeting: true }]) {
      request.mockClear();
      expect(await runCmdAction(runs(wheelItems(s, NOW)[1]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', text: '免打扰已结束' });
      expect(request.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([['PUT', '/observation/quiet', { until: null }], ['PUT', '/observation/meeting', { on: false }]]);
    }
  });

  it('结束免打扰 that agentd answers with 开会 still on says so', async () => {
    const bridge = stackBridge();
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/observation/meeting' ? Promise.resolve({ status: 200, body: { meeting: true } as never }) : request(method, path, body));
    const s = { ...STATE, meeting: true };
    expect(await runCmdAction(runs(wheelItems(s, NOW)[1]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', text: '免打扰未能结束 │ 请重试' });
  });

  it('暂停观察 holds 02 as 结束免打扰, which resumes observation through native too; with the pause alone it says so', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    const paused = { ...STATE, plugins: ['screen_awareness'], pausedUntil: NOW + 60_000 } satisfies DesktopState;
    expect(wheelItems(paused, NOW)[1]).toMatchObject({ id: 'quietEnd', label: '结束免打扰', desc: '恢复桌面观察', on: true });
    expect(wheelItems({ ...paused, pausedUntil: NOW - 1000 }, NOW)[1]).toMatchObject({ id: 'quiet', deeper: true });
    expect(wheelItems({ ...paused, plugins: [] }, NOW)[1]).toMatchObject({ id: 'quiet', deeper: true });
    expect(await runCmdAction(runs(wheelItems(paused, NOW)[1]), ctx(bridge, paused, NOW))).toEqual({ kind: 'receipt', text: '已恢复观察' });
    expect(request.mock.calls.map((c) => c[1])).toEqual(['/observation/quiet', '/observation/meeting']);
    expect(action.mock.calls).toEqual([['resumeObservation']]);
    const quiet = { ...paused, quietUntil: NOW + 60_000, meeting: true };
    expect(await runCmdAction(runs(wheelItems(quiet, NOW)[1]), ctx(bridge, quiet, NOW))).toMatchObject({ text: '免打扰已结束' });
    // 屏幕感知 off: agentd refuses the pause route, so it is not asked.
    action.mockClear();
    await runCmdAction(runs(wheelItems({ ...STATE, meeting: true }, NOW)[1]), ctx(bridge, { ...STATE, meeting: true }, NOW));
    expect(action).not.toHaveBeenCalled();
  });

  it('结束免打扰 whose resume agentd answered with the pause still held says it did not end', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.desktop, 'action').mockRejectedValue({ code: 'unconfirmed', detail: 'paused_until' });
    const paused = { ...STATE, plugins: ['screen_awareness'], pausedUntil: NOW + 60_000 } satisfies DesktopState;
    expect(await runCmdAction(runs(wheelItems(paused, NOW)[1]), ctx(bridge, paused, NOW))).toEqual({ kind: 'receipt', text: '免打扰未能结束 │ 请重试' });
  });

  it('暂停观察 1 小时 goes to native, as agentd keeps the pause from the desktop panels, with when it ends', async () => {
    expect(AGENTD_ROUTES.find((r) => r.method === 'PUT' && r.path === '/observation/paused')?.surfaces).not.toContain('stack');
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    const s = { ...STATE, plugins: ['screen_awareness'] } satisfies DesktopState;
    expect(await runCmdAction(runs(quietItems(s, NOW)[5]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', text: '已暂停观察 │ 15:32 恢复' });
    expect(action.mock.calls).toEqual([['pauseObservation']]);
    expect(request).not.toHaveBeenCalled();
  });

  it('a rest on 免打扰 under way when 开会 starts elsewhere runs nothing once the wait ends, nor does the release there', async () => {
    const { bridge, command, push } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await flush(() => vi.advanceTimersByTimeAsync(100));
    await push({ ...STATE, meeting: true });
    expect(screen.getByRole('menuitem', { name: '2 结束免打扰' })).toBeTruthy();
    await flush(() => vi.advanceTimersByTimeAsync(300));
    await command({ kind: 'ringPointer', phase: 'up', x: 71, y: -71, ms: 900 });
    expect(observationWrites(request)).toEqual([]);
  });

  it('自定义时长\'s card takes the keys at once, Esc goes back to 免打扰\'s level, and 开始免打扰 needs whole minutes 1–1440', async () => {
    const { bridge } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '2' }));
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    expect(document.activeElement).toBe(box);
    const start = () => screen.getByRole('button', { name: '开始免打扰' });
    for (const text of ['', '0', '1441', '1.5', 'abc', '1,5', '1 5', '12,00', '1,2000', ',120', '120,', '1,,200']) {
      fireEvent.change(box, { target: { value: text } });
      expect(isDisabled(start()), JSON.stringify(text)).toBe(true);
      expect(document.getElementById(start().getAttribute('aria-describedby') ?? '')?.textContent).toBe('请输入 1–1440 的整数分钟');
      fireEvent.click(start());
    }
    expect(observationWrites(request)).toEqual([]);
    fireEvent.keyDown(box, { key: 'Escape' });
    await flush(async () => {});
    expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '4 自定义时长' })).toBeTruthy();
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    const again = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    fireEvent.change(again, { target: { value: '1,200' } });
    const at = Date.now();
    await flush(async () => fireEvent.keyDown(again, { key: 'Enter' }));
    const sent = request.mock.calls.find((c) => c[1] === '/observation/quiet')?.[2] as { until: number };
    expect(sent.until).toBeGreaterThanOrEqual(Math.floor((at + 1200 * 60_000) / 1000));
    expect(sent.until).toBeLessThanOrEqual(Math.ceil((Date.now() + 1200 * 60_000) / 1000));
  });

  it('a 免打扰 pick takes no other pick, on the wheel or the card, until agentd has answered it', async () => {
    const { bridge } = await wheelOn(STATE);
    const answers: (() => void)[] = [];
    const request = bridge.agentd.request.bind(bridge.agentd);
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path.startsWith('/observation') ? new Promise((resolve) => answers.push(() => void request(method, path, body).then(resolve))) : request(method, path, body));
    const close = vi.spyOn(bridge.window, 'close');
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '1' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '5' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '4' }));
    expect(screen.queryByRole('button', { name: '开始免打扰' })).toBeNull();
    expect(observationWrites(spy)).toEqual(['/observation/quiet']);
    await flush(async () => answers.forEach((a) => a()));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    cleanup();
    const card = await wheelOn(STATE);
    const out: (() => void)[] = [];
    const sent = vi.spyOn(card.bridge.agentd, 'request').mockImplementation(() => new Promise((resolve) => out.push(() => resolve({ status: 200, body: { quiet_until: null } as never }))));
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '2' }));
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '开始免打扰' })));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '开始免打扰' })));
    expect(observationWrites(sent)).toEqual(['/observation/quiet']);
    await flush(async () => out.forEach((a) => a()));
  });

  it('a 免打扰 pick still out when the wheel opens again takes no pick there, and its answer does not close the new wheel', async () => {
    for (const reopen of ['open', 'close then open'] as const) {
      const { bridge, command } = await wheelOn(STATE);
      const answers: (() => void)[] = [];
      const request = bridge.agentd.request.bind(bridge.agentd);
      const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
        path.startsWith('/observation') ? new Promise((resolve) => answers.push(() => void request(method, path, body).then(resolve))) : request(method, path, body));
      const close = vi.spyOn(bridge.window, 'close');
      const notice = vi.spyOn(bridge.desktop, 'notice');
      const key = (k: string) => flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: k }));
      await key('2');
      await key('1');
      if (reopen !== 'open') await command({ kind: 'close' });
      await command({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
      await screen.findByRole('menu', { name: '角色的轮盘' });
      await key('2');
      await key('2');
      expect(observationWrites(spy), reopen).toEqual(['/observation/quiet']);
      await flush(async () => answers.splice(0).forEach((a) => a()));
      await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
      expect(close, reopen).not.toHaveBeenCalled();
      expect(screen.getByRole('menu', { name: '角色的轮盘' })).toBeTruthy();
      // Answered: the wheel open now takes picks again.
      await key('2');
      await key('2');
      expect(observationWrites(spy), reopen).toEqual(['/observation/quiet', '/observation/quiet']);
      await flush(async () => answers.splice(0).forEach((a) => a()));
      await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('隐藏 hides her through native and closes the wheel', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('hide'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['hide']]);
  });

  it('The held right button resting on 动作, then on 舞蹈, opens their levels, and its release on a dance plays it', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue(DANCES);
    vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: ['mmd_jile'], loop: 'off', speed: 1 });
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    const listeners = new Set<(c: DesktopCommand) => void>();
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    });
    const push = (c: DesktopCommand) => flush(async () => listeners.forEach((cb) => cb(c)));
    mount('#/cmd?still=1');
    await push({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
    await screen.findByRole('menu', { name: '角色的轮盘' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await push({ kind: 'ringPointer', phase: 'move', x: 0, y: -100 });
    await flush(() => vi.advanceTimersByTimeAsync(350));
    expect(screen.getByRole('menuitem', { name: '1 舞蹈' })).toBeTruthy();
    await push({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await push({ kind: 'ringPointer', phase: 'move', x: 0, y: -100 });
    await flush(() => vi.advanceTimersByTimeAsync(350));
    expect(screen.getByRole('menuitem', { name: '1 极乐净土' })).toBeTruthy();
    await push({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await push({ kind: 'ringPointer', phase: 'move', x: 0, y: -100 });
    await push({ kind: 'ringPointer', phase: 'up', x: 0, y: -100, ms: 900 });
    expect(play).toHaveBeenCalledWith({ start: 0 });
  });

  it('停止 stops her play through native with a receipt; a setlist dance plays her list from it, any other plays alone; a pose goes to native, 自动 with none', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    const play = vi.spyOn(bridge.avatar, 'playPlaylist');
    const alone = vi.spyOn(bridge.avatar, 'playAction').mockResolvedValue();
    const playing = { ...STATE, playing: 'mmd_lamb' };
    const stop = wheelItems(playing, Date.now(), DANCES)[0];
    expect(await runCmdAction(runs(stop), ctx(bridge, playing))).toEqual({ kind: 'receipt', text: '动作已停止' });
    const [first, other] = danceItems(STATE, ['mmd_gone', 'mmd_jile'], DANCES);
    play.mockResolvedValueOnce({ ok: true });
    expect(await runCmdAction(runs(first), ctx(bridge))).toEqual({ kind: 'close' });
    expect(play).toHaveBeenCalledWith({ start: 1 });
    play.mockResolvedValueOnce({ ok: false, reason: 'not_started' });
    expect(await runCmdAction(runs(first), ctx(bridge))).toMatchObject({ kind: 'receipt', text: '极乐净土 未能播放：角色未响应播放请求' });
    expect(await runCmdAction(runs(other), ctx(bridge))).toEqual({ kind: 'close' });
    expect(alone.mock.calls).toEqual([['mmd_love', 1]]);
    expect(play).toHaveBeenCalledTimes(2);
    const [auto, , , sit] = poseItems({ ...STATE, poses: POSES });
    expect(await runCmdAction(runs(sit), ctx(bridge))).toEqual({ kind: 'close' });
    expect(await runCmdAction(runs(auto), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['stopPlay'], ['pose', 'pose_sit'], ['pose', undefined]]);
  });
});

describe('快速输入 under the bubble', () => {
  async function openInput() {
    mount('#/bubble?mode=input&still=1');
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: '你好' } });
    return box as HTMLTextAreaElement;
  }

  it('a failed send keeps the text; agentd offers 重启后台服务', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'agentd' });
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue();
    const box = await openInput();
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect((await screen.findByRole('alert')).textContent).toContain('已保留输入内容');
    expect(box.value).toBe('你好');
    expect(screen.getByRole('dialog', { name: '快速输入' }).dataset.err).toBe('agentd');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '重启后台服务' })));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('a kernel failure offers 重新检测, which sends the kept text again', async () => {
    const bridge = stackBridge();
    const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
    const box = await openInput();
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    await flush(async () => fireEvent.click(await screen.findByRole('button', { name: /重试发送/ })));
    expect(say).toHaveBeenCalledTimes(2);
    expect(say).toHaveBeenLastCalledWith({ text: '你好', attachWindow: false, surface: 'quick_input' });
  });

  it('past 2000 characters 发送 is off and says where a long text goes; ⏎ sends nothing', async () => {
    const bridge = stackBridge();
    const say = vi.spyOn(bridge.desktop, 'say');
    const box = await openInput();
    fireEvent.change(box, { target: { value: '长'.repeat(2001) } });
    expect(screen.getByRole('alert').textContent).toContain('最多 2000 字，长文请在对话页发送');
    const sendBtn = screen.getByRole('button', { name: /发送消息/ }) as HTMLButtonElement;
    expect(isDisabled(sendBtn)).toBe(true);
    fireEvent.click(sendBtn);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(say).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: `  ${'长'.repeat(2000)}  ` } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a draft kept by esc survives the input folding, and a sent line clears it', async () => {
    const bridge = stackBridge();
    const listeners = new Set<(c: DesktopCommand) => void>();
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    });
    const push = (c: DesktopCommand) => flush(async () => listeners.forEach((cb) => cb(c)));
    mount('#/bubble?mode=input&still=1');
    await push({ kind: 'open', mode: 'input' });
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: '没写完的话' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    await push({ kind: 'open', mode: 'input' });
    const again = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    expect(again.value).toBe('没写完的话');
    await flush(async () => fireEvent.keyDown(again, { key: 'Enter' }));
    await waitFor(() => expect(document.querySelector('[data-comm-log]')?.textContent).toContain('没写完的话'));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    await push({ kind: 'open', mode: 'input' });
    expect(((await screen.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('');
  });

  it('a prefill alone does not send', async () => {
    const bridge = stackBridge();
    const say = vi.spyOn(bridge.desktop, 'say');
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      queueMicrotask(() => cb({ kind: 'open', mode: 'input', prefill: '派发任务：' }));
      return () => {};
    });
    mount('#/bubble?mode=input&still=1');
    const box = (await screen.findByDisplayValue('派发任务：')) as HTMLTextAreaElement;
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(say).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: '派发任务：整理周报' } });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith(expect.objectContaining({ text: '派发任务：整理周报' }));
  });
});

it('greys 送礼物 with why when her action list did not read', async () => {
  const { bridge, command } = await wheelOn(STATE);
  vi.spyOn(bridge.avatar, 'actions').mockRejectedValue(new Error('renderer gone'));
  await command({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
  const wheel = await screen.findByRole('menu', { name: '角色的轮盘' });
  await flush(async () => {});
  fireEvent.keyDown(wheel, { key: '7' });
  await waitFor(() => expect(wheel.textContent).toContain('没有读到角色的动作列表，暂时不能送礼物。关掉轮盘再打开会重新读取'));
});

// Native pushes the anchor as her head moves and the whole desktop state at each clause of her voice; the wheel draws neither.
describe('a push the open wheel does not draw', () => {
  it('renders the wheel again for neither a moved head nor her voice playback', async () => {
    const bridge = stackBridge();
    let send: (s: DesktopState) => void = () => {};
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((send = cb), cb(STATE), () => {}));
    let anchor: (a: DesktopAnchor) => void = () => {};
    vi.spyOn(bridge.window, 'onAnchor').mockImplementation((cb) => ((anchor = cb), () => {}));
    const listeners = new Set<(c: DesktopCommand) => void>();
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (listeners.add(cb), () => listeners.delete(cb)));
    window.location.hash = '#/cmd?still=1';
    let renders = 0;
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Profiler id="cmd" onRender={() => void (renders += 1)}>
          <CmdRoot />
        </Profiler>
      </QueryClientProvider>,
    );
    await flush(async () => listeners.forEach((cb) => cb({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } })));
    await screen.findByRole('menu', { name: '角色的轮盘' });
    const at: DesktopAnchor = { panel: 'cmd', state: 'settled', side: 'right', docked: null, far: false, toHead: { dx: -40, dy: 0 }, room: { width: 400, height: 400 } };
    await flush(async () => anchor(at));
    const before = renders;
    await flush(async () => anchor({ ...at, toHead: { dx: -52, dy: 14 } }));
    await flush(async () => send({ ...STATE, playback: { u1: 'playing' } }));
    expect(renders).toBe(before);
    expect(screen.getByRole('menu', { name: '角色的轮盘' })).toBeTruthy();
  });
});
