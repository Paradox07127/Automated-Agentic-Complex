import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, DesktopState, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { CmdRoot } from '../../src/surfaces/desktop/CmdRoot';
import type { AvatarAction } from '../../src/bridge';
import type { WireRuntimePublic } from '../../src/domain';
import { AGENTD_ROUTES } from '../../src/bridge/agentd-routes.generated';
import { failureText } from '../../src/domain/errorText';
import { NOW } from '../../src/mock/fixtures/clock';
import { actionItems, danceItems, giftOff, liveLabel, pendingCount, placeItems, playItems, poseItems, quietItems, viewItems, wheelItems, type CmdItem } from '../../src/surfaces/desktop/cmd/actions';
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
  clickThroughAll: false,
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
  computerUseActive: false,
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
  it('展示\'s level: 半身, on in bust, 调整镜头 (调整半身 in bust) and 拍照; 位置与大小 is 全身\'s, and 半身 has 重置位置 in its place', () => {
    expect(viewItems(STATE).map((i) => [i.id, i.label, i.on ?? false])).toEqual([['framing', '半身', false], ['adjustCamera', '调整镜头', false], ['photo', '拍照', false]]);
    expect(viewItems({ ...STATE, framing: 'bust' })[0]).toMatchObject({ id: 'framing', on: true });
    expect(placeItems(STATE).map((i) => [i.id, i.label, i.on ?? false])).toEqual([['resize', '调整大小', false], ['home', '重置位置', false], ['roam', '自由活动', false]]);
    expect(placeItems({ ...STATE, framing: 'full', freeRoam: true })[2]).toMatchObject({ id: 'roam', on: true });
    expect(viewItems({ ...STATE, framing: 'bust' })[1]).toMatchObject({ id: 'adjustCamera', label: '调整半身', desc: '镜头、头部高低、大小和离底边高度' });
    expect(wheelItems(STATE)[4]).toMatchObject({ id: 'place', deeper: true });
    expect(wheelItems({ ...STATE, framing: 'bust' })[4]).toMatchObject({ id: 'home', label: '重置位置' });
    expect(wheelItems({ ...STATE, framing: 'bust' })[4]).not.toHaveProperty('deeper');
  });
  it('01 is 动作, opening a level, while nothing plays, and 停止 naming the play while she plays', () => {
    const now = 1_800_000_000_000;
    expect(wheelItems(STATE, now, DANCES)[0]).toMatchObject({ id: 'actions', label: '动作', icon: 'play', deeper: true });
    expect(wheelItems({ ...STATE, playing: null }, now, DANCES)[0]?.id).toBe('actions');
    const stop = wheelItems({ ...STATE, playing: 'mmd_lamb' }, now, DANCES)[0];
    expect(stop).toMatchObject({ id: 'stop', label: '停止动作', icon: 'stop', on: true, desc: 'Lamb.' });
    expect(stop?.deeper).toBeUndefined();
    // A play her list does not name is named by its id.
    expect(wheelItems({ ...STATE, playing: 'chain_x' }, now, DANCES)[0]).toMatchObject({ id: 'stop', desc: 'chain_x' });
  });

  it('with 舞蹈 off the wheel offers no dance, setlist or dance page', () => {
    expect(actionItems({ ...STATE, poses: POSES, plugins: ['light_ai'] }, ['mmd_jile'], DANCES).map((i) => i.id)).toEqual(['poses']);
    expect(playItems({ ...STATE, plugins: ['light_ai'] }).map((i) => i.id)).toEqual(['goFeatures']);
  });

  it('动作\'s level: 舞蹈, 播放歌单, 姿态; 玩法 holds 舞蹈 and the plug-ins that are on, then 更多功能', () => {
    // 舞蹈 is on by default: these lists name the other plug-ins.
    const ids = (plugins: DesktopState['plugins']) => actionItems({ ...STATE, poses: POSES, plugins: [...plugins, 'dance'] }, ['mmd_jile'], DANCES).map((i) => i?.id ?? null);
    expect(ids(['light_ai'])).toEqual(['dances', 'playlist', 'poses']);
    expect(ids(['motion_generation', 'motion_capture'])).toEqual(['dances', 'playlist', 'poses']);
    const play = (plugins: DesktopState['plugins']) => playItems({ ...STATE, plugins: [...plugins, 'dance'] }).map((i) => i.id);
    expect(play(['light_ai', 'motion_generation'])).toEqual(['goMmd', 'goGenerate', 'goFeatures']);
    expect(play(['card_game', 'motion_capture', 'motion_generation'])).toEqual(['goMmd', 'goGenerate', 'goMocap', 'playCards', 'goFeatures']);
    expect(wheelItems({ ...STATE, plugins: ['card_game'] })[7]).toMatchObject({ id: 'play', deeper: true });
    expect(wheelItems({ ...STATE, plugins: ['light_ai'] })[7]).toMatchObject({ id: 'goFeatures', to: { page: 'features' } });
    const level = actionItems({ ...STATE, poses: POSES, plugins: ['motion_generation', 'motion_capture', 'dance'] }, ['mmd_jile'], DANCES);
    expect(level.map((i) => i?.label)).toEqual(['舞蹈', '播放演出列表', '姿态']);
    expect(level[0]).toMatchObject({ id: 'dances', deeper: true });
    expect(level[1]).toMatchObject({ id: 'playlist', start: 0 });
    expect(level[1]?.off).toBeUndefined();
    expect(level[2]).toMatchObject({ id: 'poses', deeper: true });
    // 玩法 with none of its plug-ins on holds 舞蹈 and 更多功能; developer mode adds 协作 and 协作设置 before 更多功能.
    expect(play([])).toEqual(['goMmd', 'goFeatures']);
    expect(playItems({ ...STATE, plugins: ['dance'] }, true).map((i) => i.id)).toEqual(['goMmd', 'collaborate', 'setupShare', 'goFeatures']);
    const on = playItems({ ...STATE, plugins: ['motion_generation', 'motion_capture', 'card_game', 'dance'] });
    expect(on[1]?.to).toEqual({ page: 'character', pane: 'motion', view: 'generate' });
    expect(on[2]?.to).toEqual({ page: 'character', pane: 'mmd', view: 'mocap' });
    expect(on[3]).toMatchObject({ id: 'playCards' });
    expect(on[3]?.to).toBeUndefined();
    expect(on.map((i) => i.label)).toEqual(['舞蹈', '动作生成', '视频动捕', '打牌', '更多功能']);
  });

  it('播放歌单 is off while her setlist holds no dance she has', () => {
    for (const setlist of [[], ['mmd_gone']]) expect(actionItems(STATE, setlist, DANCES)[1]).toMatchObject({ id: 'playlist', off: '演出列表是空的，先在舞蹈页加入舞蹈' });
  });

  it('a dance her renderer cannot play is neither in 舞蹈 nor counted for 播放歌单, and the rest keep their place in the saved list', () => {
    const lost: AvatarAction = { ...dance('mmd_lost', '缺失舞'), missing: true, playable: false };
    const actions = [lost, ...DANCES.slice(0, 3)];
    expect(actionItems(STATE, ['mmd_lost'], actions)[1]).toMatchObject({ id: 'playlist', off: '演出列表是空的，先在舞蹈页加入舞蹈' });
    const level = danceItems(STATE, ['mmd_lost', 'mmd_jile'], actions);
    expect(level.map((i) => i?.label ?? null)).toEqual(['极乐净土', '恋爱循环（完整版）', null, null, null, null, null, '打开舞蹈页']);
    expect(level[0]).toMatchObject({ id: 'dance', start: 1 });
  });

  it('舞蹈\'s level: her setlist\'s dances in its order, then her other dances in list order, 7 at most, and 打开舞蹈页 at 08', () => {
    const setlist = ['mmd_lamb', 'mmd_gone', 'mmd_jile', 'mmd_lamb'];
    const level = danceItems({ ...STATE, playing: 'mmd_love' }, setlist, DANCES);
    expect(level.map((i) => i?.label ?? null)).toEqual(['Lamb.', '极乐净土', '恋爱循环（完整版）', 'ヒバナ', '舞五', '舞六', '舞七', '打开舞蹈页']);
    // A setlist dance plays the list on from its place in the saved list; any other plays alone.
    expect(level.slice(0, 7).map((i) => [i?.start, i?.play])).toEqual([[0, undefined], [2, undefined], [undefined, 'mmd_love'], [undefined, 'mmd_hibana'], [undefined, 'mmd_e'], [undefined, 'mmd_f'], [undefined, 'mmd_g']]);
    expect(level[2]).toMatchObject({ id: 'dance', icon: 'play', desc: '04:12', on: true });
    expect(level[7]).toMatchObject({ id: 'goMmd', to: { page: 'character', pane: 'mmd' } });
    const more = [...DANCES, dance('mmd_h', '舞八')];
    expect(danceItems(STATE, [], more).map((i) => i?.label ?? null)).toEqual(['极乐净土', '恋爱循环（完整版）', 'Lamb.', 'ヒバナ', '舞五', '舞六', '舞七', '打开舞蹈页']);
    expect(danceItems(STATE, [], DANCES.slice(0, 3)).map((i) => i?.id ?? null)).toEqual(['dance', 'dance', null, null, null, null, null, 'goMmd']);
  });

  it('姿态\'s level: 自动 and her poses; the held one is marked, one she lacks is off with why; no poses greys 姿态', () => {
    const level = poseItems({ ...STATE, poses: POSES });
    expect(level.map((i) => i?.label)).toEqual(['自动', '站', '叉腰', '坐', '坐地', '躺']);
    expect(level.map((i) => i?.pose)).toEqual([null, 'pose_stand', 'pose_akimbo', 'pose_sit', 'pose_floor', null]);
    expect(level.map((i) => i?.on ?? false)).toEqual([false, false, false, true, false, false]);
    expect(level[5]).toMatchObject({ id: 'pose', off: '这个角色没有这个姿态的原作动作' });
    expect(poseItems({ ...STATE, poses: { ...POSES, current: null } })[0]?.on).toBe(true);
    // A renderer without `poses` (Windows today) sends none.
    for (const s of [STATE, { ...STATE, poses: null }]) expect(actionItems(s, [], DANCES)[2]).toMatchObject({ id: 'poses', off: '当前版本角色不支持姿态设置' });
  });

  it('05 opens 位置与大小, whose first slot is 调整大小; 02 follows quiet and 开会', () => {
    const now = 1_800_000_000_000;
    expect(wheelItems(STATE, now)[4]).toMatchObject({ id: 'place', label: '位置与大小', icon: 'tune', deeper: true });
    expect(placeItems(STATE)[0]).toMatchObject({ id: 'resize', label: '调整大小', icon: 'tune', desc: '拖动或输入比例，调整大小和地面高度' });
    expect(wheelItems({ ...STATE, quietUntil: now + 60_000 }, now)[1]).toMatchObject({ id: 'quietEnd', label: '结束免打扰', on: true });
    expect(wheelItems({ ...STATE, meeting: true }, now)[1]).toMatchObject({ id: 'quietEnd', label: '结束免打扰', on: true });
    expect(wheelItems({ ...STATE, quietUntil: now - 60_000 }, now)[1]).toMatchObject({ id: 'quiet', label: '免打扰', deeper: true });
  });
  it('免打扰\'s level: 30 分钟, 1 小时, 到明早 7 点, 自定义时长, 开会 and 暂停观察 1 小时, greyed with why while 屏幕感知 is off', () => {
    const level = quietItems({ ...STATE, plugins: ['screen_awareness'] }, NOW);
    expect(level.map((i) => i.label)).toEqual(['30 分钟', '1 小时', '到明早 7 点', '自定义时长', '开会', '暂停观察']);
    expect(level.map((i) => i.minutes)).toEqual([30, 60, null, undefined, undefined, undefined]);
    expect(level.map((i) => i.desc ?? '')).toEqual(['15:02 恢复', '15:32 恢复', '07:00 恢复', '', '直至手动结束', '15:32 恢复']);
    expect(level[5]?.off).toBeUndefined();
    expect(quietItems(STATE, NOW)[5]).toMatchObject({ id: 'pauseObserve', off: expect.stringContaining('屏幕感知') });
  });

  it('the first level in order, 08 更多功能 while no 玩法 plug-in is on, and no 快速输入; 拍照 ends 展示\'s level, greyed with why while her renderer lists no `capture`', () => {
    const level = wheelItems({ ...STATE, plugins: ['light_ai', 'screen_reading'] });
    expect(level.map((i) => i?.id)).toEqual(['actions', 'quiet', 'view', 'hide', 'place', 'goChat', 'gift', 'goFeatures']);
    expect(level[5]).toMatchObject({ id: 'goChat', icon: 'g-chat' });
    expect(level[3]).toMatchObject({ id: 'hide', label: '隐藏', icon: 'privacy' });
    expect(level[2]).toMatchObject({ id: 'view', icon: 'g-image' });
    expect(viewItems(STATE).at(-1)).toMatchObject({ id: 'photo', label: '拍照', icon: 'eye', desc: '拍摄透明背景的角色图像' });
    expect(viewItems({ ...STATE, capture: true }).at(-1)?.off).toBeUndefined();
    expect(viewItems({ ...STATE, framing: 'bust', capture: false }).at(-1)).toMatchObject({ id: 'photo', off: '当前渲染器未提供截图能力' });
  });

  it('打开对话 leaves its slot empty while neither AI 对话 nor the other kernels\' bridge runs', () => {
    expect(wheelItems({ ...STATE, plugins: ['screen_reading'] })[5]).toBeNull();
    expect(wheelItems({ ...STATE, plugins: ['screen_reading'] })[6]).toMatchObject({ id: 'gift' });
    expect(wheelItems({ ...STATE, plugins: ['harness_bridge'] })[5]?.off).toBeUndefined();
    expect(wheelItems(STATE)[5]?.off).toBeUndefined();
  });
  it('送礼物 is greyed with why when her package has no gift action, or has it missing', () => {
    expect(giftOff([{ id: 'receive_gift', label: '收礼', enabled: true }])).toBeNull();
    expect(giftOff([{ id: 'wave', label: '挥手', enabled: true }])).toBe('当前角色尚未导入原作赠礼动作');
    expect(giftOff([{ id: 'interact_receive_gift', label: '收礼', enabled: true, missing: true, missingReason: '缺动作文件' }])).toBe('缺动作文件');
    expect(wheelItems(STATE, NOW, DANCES, false, '缺动作文件')[6]).toMatchObject({ id: 'gift', label: '送礼物', off: '缺动作文件' });
    expect(wheelItems(STATE, NOW, DANCES)[6]?.off).toBeUndefined();
  });

  it('counts questions, approvals and results in presence, past the first 3', () => {
    expect(pendingCount({ pending: { questions: [{}], questions_more: 0, approvals: [{}, {}, {}], approvals_more: 2, results: [], tasks: [{}] } })).toBe(6);
    expect(pendingCount(null)).toBe(0);
  });

  it('a collaboration that waits on the user reads as such, though no frame is being taken', () => {
    const label = liveLabel({ on: true, scope: 'window', phase: 'review', receiving: false, pending: 1, fps: 30, video: false, voice: false, ended: null });
    expect(label).toContain('等待确认');
    expect(label).not.toContain('已连接，按需查看');
  });

});

describe('the wheel', () => {
  const center = { en: 'AGENTIC COMPLEX', name: '示例甲', desc: '待命' };
  /** A level whose 03, where 展示 sits on the level above, opens a level too. */
  const DEEPER_AT_03: (CmdItem | null)[] = [null, null, { id: 'poses', label: '姿态', icon: 'pin', deeper: true }, null, null, null, null, null];

  it('the cmd preview shows it', async () => {
    stackBridge();
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
  });

  it('draws the outer line as nearly a whole circle, not the short reversed arc across its gap', () => {
    const { container } = render(<CommandRing items={wheelItems(STATE)} center={center} onRun={() => {}} onClose={() => {}} />);
    const outer = [...container.querySelectorAll('path')].map((p) => p.getAttribute('d') ?? '').find((d) => d.includes('A99 99 '));
    // SVG arc flags: large-arc then sweep; the outer line spans about 337°, so it must take the large arc.
    expect(outer).toMatch(/A99 99 0 1 1 /);
  });

  it('shows 8 slots numbered by their place with their names, one level, and the key help only while ⌘ is held', () => {
    render(<CommandRing items={wheelItems(STATE)} center={center} onRun={() => {}} onClose={() => {}} />);
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    expect(within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label')?.[0])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(within(wheel).getByRole('menuitem', { name: '4 隐藏' })).toBeTruthy();
    expect(within(wheel).getByRole('menuitem', { name: '5 位置与大小' })).toBeTruthy();
    expect(within(wheel).getByRole('menuitem', { name: '8 玩法' })).toBeTruthy();
    expect(wheel.textContent).toContain('示例甲');
    expect(wheel.closest('[data-keys]')).toBeNull();
    flush(() => void fireEvent.keyDown(window, { key: 'Meta', metaKey: true }));
    expect(wheel.closest('[data-keys]')).not.toBeNull();
    flush(() => void fireEvent.keyUp(window, { key: 'Meta' }));
    expect(wheel.closest('[data-keys]')).toBeNull();
  });

  it('1–8 run their slot directly, a greyed slot does not run, esc closes', () => {
    const onRun = vi.fn();
    const onClose = vi.fn();
    const view = render(<CommandRing items={viewItems({ ...STATE, capture: false })} center={center} onRun={onRun} onClose={onClose} />);
    let wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    fireEvent.keyDown(wheel, { key: '3' });
    expect(onRun).not.toHaveBeenCalled();
    expect(wheel.textContent).toContain('当前渲染器未提供截图能力');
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

  it('opened by a right click it centres on the click; the hot key\'s sits in the middle of its box', () => {
    const at = render(<CommandRing items={wheelItems(STATE)} center={center} at={{ x: 300, y: 250 }} onRun={() => {}} onClose={() => {}} />);
    const placed = at.container.querySelector<HTMLElement>('[data-stub="GameWheel"]');
    expect([placed?.style.left, placed?.style.top]).toEqual(['40px', '-10px']);
    at.unmount();
    render(<CommandRing items={wheelItems(STATE)} center={center} onRun={() => {}} onClose={() => {}} />);
    expect(document.querySelector<HTMLElement>('[data-stub="GameWheel"]')?.style.left).toBe('');
  });

  it('a level under the first draws no empty slot; its centre, Esc and Backspace go back up; the first level\'s Esc closes', () => {
    const onRun = vi.fn();
    const onBack = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <CommandRing items={danceItems(STATE, ['mmd_jile'], DANCES.slice(0, 2))} center={{ en: '01', name: '舞蹈', desc: '' }} level="dances" onBack={onBack} onRun={onRun} onClose={onClose} />,
    );
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    expect(within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'))).toEqual(['1 极乐净土', '8 打开舞蹈页']);
    fireEvent.keyDown(wheel, { key: '3' });
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.keyDown(wheel, { key: 'Escape' });
    fireEvent.keyDown(wheel, { key: 'Backspace' });
    // jsdom lays nothing out: the centre is at 0,0.
    fireEvent.pointerDown(window, { button: 0, clientX: 0, clientY: 0 });
    expect(onBack).toHaveBeenCalledTimes(3);
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
    render(<CommandRing items={wheelItems(STATE)} center={center} onRun={onRun} onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: 'Backspace' });
    fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a held press resting 300 ms on a slot that opens a level runs it once; resting on into the next level opens nothing more', async () => {
    const onRun = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rest = (ms: number) => flush(() => vi.advanceTimersByTimeAsync(ms));
    const props = { center, onClose: () => {}, onRun };
    const level1 = wheelItems(STATE);
    const view = render(<CommandRing {...props} items={level1} press={{ phase: 'move', x: 100, y: 0 }} />);
    await rest(200);
    expect(onRun).not.toHaveBeenCalled();
    await rest(150);
    expect(onRun.mock.calls.map((c) => c[0].id)).toEqual(['view']);
    // The pointer is still on 03, now a slot that opens a level too.
    const level2 = DEEPER_AT_03;
    view.rerender(<CommandRing {...props} items={level2} level="view" press={{ phase: 'move', x: 101, y: 1 }} />);
    await rest(400);
    expect(onRun).toHaveBeenCalledTimes(1);
    view.rerender(<CommandRing {...props} items={level2} level="view" press={{ phase: 'move', x: 0, y: -100 }} />);
    view.rerender(<CommandRing {...props} items={level2} level="view" press={{ phase: 'move', x: 100, y: 0 }} />);
    await rest(350);
    expect(onRun.mock.calls.map((c) => c[0].id)).toEqual(['view', 'poses']);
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

  it('on Windows the key help shows while Ctrl is held, not the Windows key', () => {
    window.agenticComplex = { ...createFakeBridge({ surface: 'stack', still: true }), platform: 'windows' };
    render(<CommandRing items={wheelItems(STATE)} center={center} onRun={() => {}} onClose={() => {}} />);
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    flush(() => void fireEvent.keyDown(window, { key: 'Meta', metaKey: true }));
    expect(wheel.closest('[data-keys]')).toBeNull();
    flush(() => void fireEvent.keyDown(window, { key: 'Control', ctrlKey: true }));
    expect(wheel.closest('[data-keys]')).not.toBeNull();
    flush(() => void fireEvent.keyUp(window, { key: 'Control' }));
    expect(wheel.closest('[data-keys]')).toBeNull();
  });

  it('the desktop panels may read her setlist and play it from a dance', async () => {
    const bridge = stackBridge();
    const who = (await bridge.character.list()).find((c) => c.active)!.id;
    await expect(bridge.character.getPlaylist(who)).resolves.toEqual({ items: [], loop: 'off', speed: 1 });
    await expect(bridge.avatar.playPlaylist({ start: 0 })).resolves.toEqual({ ok: false, reason: 'empty' });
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

  it('pressing 6 on the opened wheel opens the chat page once and closes the panel', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    const close = vi.spyOn(bridge.window, 'close');
    mount('#/cmd?still=1&at=300,250');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '6' }));
    expect(openMain.mock.calls).toEqual([[expect.stringMatching(/^\/chat/)]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu', { name: '角色的轮盘' })).toBeNull();
  });

  it('姿态\'s level is numbered by its slot in 动作: 01 with 舞蹈 off, 03 with it on', async () => {
    const centre = () => screen.getByRole('menu', { name: '角色的轮盘' }).querySelector('[data-g="center"]')?.firstElementChild?.textContent;
    const press = (key: string) => flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key }));
    await wheelOn({ ...STATE, poses: POSES, plugins: ['light_ai'] });
    await press('1');
    await press('1');
    expect(centre()).toBe('01');
    cleanup();
    await wheelOn({ ...STATE, poses: POSES });
    await press('1');
    await press('3');
    expect(centre()).toBe('03');
  });

  it('with only 舞蹈 on, 08 is 玩法, whose level holds 舞蹈 then 更多功能', async () => {
    // Outside developer mode, which adds 协作 to 玩法.
    localStorage.setItem('ef.devMode', '0');
    try {
      await wheelOn({ ...STATE, plugins: ['dance'] });
      const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
      expect(within(wheel).getByRole('menuitem', { name: '8 玩法' })).toBeTruthy();
      await flush(async () => fireEvent.keyDown(wheel, { key: '8' }));
      expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'))).toEqual(['1 舞蹈', '2 更多功能']);
    } finally {
      localStorage.removeItem('ef.devMode');
    }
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
      await press('2');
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
});

describe('wheel actions', () => {
  const ctx = (bridge: AgenticComplexBridge, state: DesktopState | null = STATE, now = 1_800_000_000_000) => ({ bridge, state, now: () => now });

  it('免打扰\'s lengths and 开会 go to agentd\'s PUT /observation routes, open to the desktop panels; 结束免打扰 ends quiet and 开会 alike', async () => {
    for (const path of ['/observation/quiet', '/observation/meeting']) expect(AGENTD_ROUTES.find((r) => r.method === 'PUT' && r.path === path)?.surfaces).toContain('stack');
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    const [half, hour, morning, , meeting] = quietItems(STATE, NOW);
    expect(await runCmdAction(runs(hour), ctx(bridge, STATE, NOW))).toEqual({ kind: 'receipt', tone: 'success', text: '免打扰已开启 │ 15:32 恢复' });
    expect(request).toHaveBeenLastCalledWith('PUT', '/observation/quiet', { until: Math.floor((NOW + 60 * 60_000) / 1000) });
    expect(await runCmdAction(runs(half), ctx(bridge, STATE, NOW))).toMatchObject({ text: '免打扰已开启 │ 15:02 恢复' });
    expect(await runCmdAction(runs(morning), ctx(bridge, STATE, NOW))).toMatchObject({ text: '免打扰已开启 │ 07:00 恢复' });
    expect(request).toHaveBeenLastCalledWith('PUT', '/observation/quiet', { until: new Date(2026, 9, 30, 7).getTime() / 1000 });
    expect(await runCmdAction(runs(meeting), ctx(bridge, STATE, NOW))).toEqual({ kind: 'receipt', tone: 'success', text: '免打扰已开启 │ 开会，直至手动结束' });
    expect(request).toHaveBeenLastCalledWith('PUT', '/observation/meeting', { on: true });
    expect(action).not.toHaveBeenCalled();
  });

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

  it('打牌 over a game that has ended deals a new one', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path) =>
      Promise.resolve({ status: 200, body: (method === 'GET' && path === '/play/blackjack' ? { game: { phase: 'game_over' } } : { game: {} }) as never }));
    const cards = runs(playItems({ ...STATE, plugins: ['card_game'] }).find((i) => i.id === 'playCards'));
    expect(await runCmdAction(cards, ctx(bridge))).toEqual({ kind: 'close' });
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([['GET', '/play/blackjack'], ['POST', '/play/blackjack/start']]);
  });

  it('shows 协作 to everyone while the plug-in is on, and 协作设置 only in developer mode', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    const state: DesktopState = { ...STATE, plugins: ['screen_live', 'dance'] };
    expect(wheelItems(state, NOW, [], false)[7]?.id).toBe('play');
    const play = playItems(state, false, NOW);
    expect(play.map((i) => i.id)).toEqual(['goMmd', 'collaborate', 'goFeatures']);
    expect(playItems(STATE, false, NOW).map((i) => i.id)).toEqual(['goMmd', 'goFeatures']);
    await runCmdAction(runs(play[1]), ctx(bridge, state));
    expect(action.mock.calls).toEqual([['collaborate']]);
  });

  it('starts collaboration in one step with no scope in developer mode and keeps the stop action after leaving it', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    const state: DesktopState = { ...STATE, plugins: ['screen_live', 'dance'] };
    expect(wheelItems(state, NOW, [], true)[7]?.id).toBe('play');
    const play = playItems(state, true, NOW);
    expect(play.map((i) => i.id)).toEqual(['goMmd', 'collaborate', 'setupShare', 'goFeatures']);
    expect(play[1]).toMatchObject({ label: '协作' });
    expect(play[1]?.deeper).toBeUndefined();
    expect(play[2]?.to).toBeTruthy();
    expect(playItems(STATE, true, NOW)[1]?.off).toContain('实时桌面协作');
    expect(playItems({ ...state, meeting: true }, true, NOW)[1]?.off).toBeTruthy();
    await runCmdAction(runs(play[1]), ctx(bridge, state));
    expect(action.mock.calls).toEqual([['collaborate']]);
    state.live = { on: true, scope: 'window', phase: 'review', receiving: true, pending: 1, fps: 30, video: false, voice: false, ended: null };
    expect(pendingCount({ pending: { approvals: [{}] } }, state.live)).toBe(2);
    await runCmdAction(runs(wheelItems(state, NOW, [], false)[7]), ctx(bridge, state));
    expect(action).toHaveBeenLastCalledWith('collaborate', 'stop');
  });

  it('结束免打扰 ends quiet, then 开会, whatever the snapshot it was picked on said', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    // Quiet gives back 开会 as it was before it: a snapshot of 开会 alone, or of quiet just ended, may hold either.
    for (const s of [{ ...STATE, meeting: true }, { ...STATE, quietUntil: NOW + 60_000, meeting: true }, { ...STATE, quietUntil: NOW - 1000, meeting: true }]) {
      request.mockClear();
      expect(await runCmdAction(runs(wheelItems(s, NOW)[1]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', tone: 'success', text: '免打扰已结束' });
      expect(request.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([['PUT', '/observation/quiet', { until: null }], ['PUT', '/observation/meeting', { on: false }]]);
    }
  });

  it('结束免打扰 that agentd answers with 开会 still on says so', async () => {
    const bridge = stackBridge();
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/observation/meeting' ? Promise.resolve({ status: 200, body: { meeting: true } as never }) : request(method, path, body));
    const s = { ...STATE, meeting: true };
    expect(await runCmdAction(runs(wheelItems(s, NOW)[1]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', tone: 'danger', text: '免打扰未能结束 │ 请再试一次' });
  });

  it('暂停观察 holds 02 as 结束免打扰, which resumes observation through native too; with the pause alone it says so', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    const paused = { ...STATE, plugins: ['screen_awareness'], pausedUntil: NOW + 60_000 } satisfies DesktopState;
    expect(wheelItems(paused, NOW)[1]).toMatchObject({ id: 'quietEnd', label: '结束免打扰', desc: '恢复观察', on: true });
    expect(wheelItems({ ...paused, pausedUntil: NOW - 1000 }, NOW)[1]).toMatchObject({ id: 'quiet', deeper: true });
    expect(wheelItems({ ...paused, plugins: [] }, NOW)[1]).toMatchObject({ id: 'quiet', deeper: true });
    expect(await runCmdAction(runs(wheelItems(paused, NOW)[1]), ctx(bridge, paused, NOW))).toEqual({ kind: 'receipt', tone: 'success', text: '已恢复观察' });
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
    expect(await runCmdAction(runs(wheelItems(paused, NOW)[1]), ctx(bridge, paused, NOW))).toEqual({ kind: 'receipt', tone: 'danger', text: '免打扰未能结束 │ 请再试一次' });
  });

  it('a refused 开会 reads as agentd\'s status, not as a request never sent', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 503, body: { error: 'http_503' } as never, error: { code: 'http_503' } });
    const [, , , , meeting] = quietItems(STATE, NOW);
    const out = await runCmdAction(runs(meeting), ctx(bridge, STATE, NOW));
    expect(out).toEqual({ kind: 'receipt', tone: 'danger', text: `开会 操作失败：${failureText({ status: 503, code: 'http_503' }).text}` });
    expect(failureText({ status: 503, code: 'http_503' }).text).not.toBe(failureText({ status: 0, code: 'http_503' }).text);
  });

  it('暂停观察 1 小时 goes to native, as agentd keeps the pause from the desktop panels, with when it ends', async () => {
    expect(AGENTD_ROUTES.find((r) => r.method === 'PUT' && r.path === '/observation/paused')?.surfaces).not.toContain('stack');
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    const s = { ...STATE, plugins: ['screen_awareness'] } satisfies DesktopState;
    expect(await runCmdAction(runs(quietItems(s, NOW)[5]), ctx(bridge, s, NOW))).toEqual({ kind: 'receipt', tone: 'success', text: '已暂停观察 │ 15:32 恢复' });
    expect(action.mock.calls).toEqual([['pauseObservation']]);
    expect(request).not.toHaveBeenCalled();
  });

  it('2 opens 免打扰 in place, Esc goes back up, and 1 小时 starts an hour of it', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const notice = vi.spyOn(bridge.desktop, 'notice');
    const close = vi.spyOn(bridge.window, 'close');
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    expect(within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'))).toEqual(['1 30 分钟', '2 1 小时', '3 到明早 7 点', '4 自定义时长', '5 开会', '6 暂停观察']);
    expect(wheel.textContent).toContain('免打扰');
    await flush(async () => fireEvent.keyDown(wheel, { key: 'Escape' }));
    expect(within(wheel).getByRole('menuitem', { name: '2 免打扰' })).toBeTruthy();
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    const before = Date.now();
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    const hour = request.mock.calls.find((c) => c[1] === '/observation/quiet')?.[2] as { until: number };
    expect(hour.until).toBeGreaterThanOrEqual(Math.floor((before + 60 * 60_000) / 1000));
    expect(hour.until).toBeLessThanOrEqual(Math.ceil((Date.now() + 60 * 60_000) / 1000));
    expect(notice.mock.calls).toEqual([[expect.stringContaining('免打扰已开启')]]);
  });

  it('自定义时长 opens a card in the wheel\'s place that starts 免打扰 for the typed minutes', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const close = vi.spyOn(bridge.window, 'close');
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '4' }));
    expect(screen.queryByRole('menu', { name: '角色的轮盘' })).toBeNull();
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    fireEvent.change(box, { target: { value: '45' } });
    fireEvent.blur(box);
    const start = Date.now();
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '开始免打扰' })));
    const typed = request.mock.calls.find((c) => c[1] === '/observation/quiet')?.[2] as { until: number };
    expect(typed.until).toBeGreaterThanOrEqual(Math.floor((start + 45 * 60_000) / 1000));
    expect(typed.until).toBeLessThanOrEqual(Math.ceil((Date.now() + 45 * 60_000) / 1000));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it('自定义时长\'s 取消 goes back to 免打扰\'s level', async () => {
    stackBridge();
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await flush(async () => fireEvent.keyDown(wheel, { key: '2' }));
    await flush(async () => fireEvent.keyDown(wheel, { key: '4' }));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '取消' })));
    expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '4 自定义时长' })).toBeTruthy();
  });

  it('自定义时长\'s 取消 after the held right button\'s release opened 免打扰 writes nothing and keeps the level', async () => {
    const { bridge, command } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    const close = vi.spyOn(bridge.window, 'close');
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await command({ kind: 'ringPointer', phase: 'up', x: 71, y: -71, ms: 400 });
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '取消' })));
    expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '4 自定义时长' })).toBeTruthy();
    expect(observationWrites(request)).toEqual([]);
    expect(close).not.toHaveBeenCalled();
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

  it('a release on 免打扰 before its rest ends, once 开会 started elsewhere turned the slot, runs nothing', async () => {
    const { bridge, command, push } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await flush(() => vi.advanceTimersByTimeAsync(100));
    await push({ ...STATE, meeting: true });
    await command({ kind: 'ringPointer', phase: 'up', x: 71, y: -71, ms: 900 });
    await flush(() => vi.advanceTimersByTimeAsync(400));
    expect(observationWrites(request)).toEqual([]);
    expect(screen.getByRole('menu', { name: '角色的轮盘' })).toBeTruthy();
  });

  it('a held press on 免打扰\'s level is spent when 开会 started elsewhere takes the level back: its release runs nothing on the first level', async () => {
    const { bridge, command, push } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    const openMain = vi.spyOn(bridge.window, 'openMain');
    const action = vi.spyOn(bridge.desktop, 'action');
    const close = vi.spyOn(bridge.window, 'close');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await flush(() => vi.advanceTimersByTimeAsync(350));
    expect(screen.getByRole('menuitem', { name: '1 30 分钟' })).toBeTruthy();
    await command({ kind: 'ringPointer', phase: 'move', x: -100, y: 0 });
    await push({ ...STATE, meeting: true });
    expect(screen.getByRole('menuitem', { name: '2 结束免打扰' })).toBeTruthy();
    await command({ kind: 'ringPointer', phase: 'move', x: -101, y: 0 });
    await command({ kind: 'ringPointer', phase: 'up', x: -101, y: 0, ms: 900 });
    await flush(() => vi.advanceTimersByTimeAsync(400));
    expect(openMain).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(observationWrites(request)).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: '角色的轮盘' })).toBeTruthy();
  });

  it('a key picks while the right button is still held', async () => {
    const { bridge, command } = await wheelOn(STATE);
    const action = vi.spyOn(bridge.desktop, 'action');
    await command({ kind: 'ringPointer', phase: 'move', x: -80, y: 0 });
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    await waitFor(() => expect(action).toHaveBeenCalledWith('hide'));
  });

  it('免打扰\'s level, or its 自定义时长 card, goes back to the first level once quiet, 开会 or the pause holds', async () => {
    for (const on of [{ meeting: true }, { quietUntil: Date.now() + 60 * 60_000 }, { plugins: ['screen_awareness'], pausedUntil: Date.now() + 60 * 60_000 }] satisfies Partial<DesktopState>[]) {
      for (const card of [false, true]) {
        const { push } = await wheelOn(STATE);
        await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '2' }));
        if (card) await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
        await push({ ...STATE, ...on });
        expect(within(screen.getByRole('menu', { name: '角色的轮盘' })).getByRole('menuitem', { name: '2 结束免打扰' }), JSON.stringify({ on, card })).toBeTruthy();
        cleanup();
      }
    }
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
      expect(start().getAttribute('title')).toBe('请输入 1–1440 的整数分钟');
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

  it('自定义时长 takes full-width digits and spaces around the number; a held key or a composing Enter does nothing', async () => {
    const { bridge } = await wheelOn(STATE);
    const request = vi.spyOn(bridge.agentd, 'request');
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '2' }));
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '4' }));
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    for (const text of [' 45 ', '１２０', '１，２００', '1,440']) {
      fireEvent.change(box, { target: { value: text } });
      expect(isDisabled(screen.getByRole('button', { name: '开始免打扰' })), JSON.stringify(text)).toBe(false);
    }
    fireEvent.change(box, { target: { value: '90' } });
    for (const init of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) await flush(async () => fireEvent.keyDown(box, { key: 'Enter', ...init }));
    await flush(async () => fireEvent.keyDown(box, { key: 'Escape', repeat: true }));
    expect(observationWrites(request)).toEqual([]);
    expect(screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' })).toBe(box);
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(observationWrites(request)).toEqual(['/observation/quiet']);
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

  it('放回原位 puts her and the panels back', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('home'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls.map((c) => c[0])).toEqual(['resetPosition', 'resetBoxes']);
  });

  it('隐藏 hides her through native and closes the wheel', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('hide'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['hide']]);
  });
  it('拍照 opens the photo overlay through native and closes the wheel', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('photo'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['photo']]);
  });

  it('半身 flips the framing with a receipt; 调整镜头 opens camera mode on her and closes the wheel', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('framing'), ctx(bridge))).toEqual({ kind: 'receipt', tone: 'success', text: '已切换为半身' });
    const bust = { ...STATE, framing: 'bust' as const };
    expect(await runCmdAction(item('framing', bust), ctx(bridge, bust))).toEqual({ kind: 'receipt', tone: 'success', text: '已切换为全身' });
    expect(await runCmdAction(item('adjustCamera'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['framing'], ['framing'], ['adjustCamera']]);
  });

  it('3 opens 展示 in place and 5 位置与大小 in full; in bust 展示 has 调整半身 and 5 is 重置位置 itself', async () => {
    for (const framing of ['full', 'bust'] as const) {
      vi.spyOn(stackBridge().desktop, 'onState').mockImplementation((cb) => (cb({ ...STATE, framing }), () => {}));
      mount('#/cmd?still=1');
      await screen.findByRole('menu', { name: '角色的轮盘' });
      await flush(async () => {});
      const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
      const slots = () => within(wheel).getAllByRole('menuitem').map((m) => m.getAttribute('aria-label'));
      await flush(async () => fireEvent.keyDown(wheel, { key: '3' }));
      expect(slots()).toEqual(['1 半身', framing === 'full' ? '2 调整镜头' : '2 调整半身', '3 拍照']);
      expect(wheel.textContent).toContain('展示');
      await flush(async () => fireEvent.keyDown(wheel, { key: 'Escape' }));
      if (framing === 'full') {
        await flush(async () => fireEvent.keyDown(wheel, { key: '5' }));
        expect(slots()).toEqual(['1 调整大小', '2 重置位置', '3 自由活动']);
        expect(wheel.textContent).toContain('位置与大小');
      } else {
        expect(slots()[4]).toBe('5 重置位置');
      }
      cleanup();
    }
  });
  it('调整大小 opens the resize frame on her through native and closes the wheel', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('resize'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['resize']]);
  });

  it('送礼物 goes to native and asks agentd nothing; one native could not play shows its reason', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const action = vi.spyOn(bridge.desktop, 'action');
    expect(await runCmdAction(item('gift'), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action).toHaveBeenCalledWith('gift');
    expect(request).not.toHaveBeenCalled();
    action.mockRejectedValue({ code: 'failed', detail: '当前角色尚未导入原作赠礼动作' });
    expect(await runCmdAction(item('gift'), ctx(bridge))).toMatchObject({ kind: 'receipt', tone: 'danger', text: expect.stringContaining('当前角色尚未导入原作赠礼动作') });
  });

  it('对话页 and 功能页 open the main window', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    for (const id of ['goChat', 'goFeatures'] as const) expect(await runCmdAction(item(id), ctx(bridge))).toEqual({ kind: 'close' });
    expect(openMain.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/^\/chat/), expect.stringMatching(/^\/features/)]);
  });

  it('播放歌单 plays her setlist from its start; 打开舞蹈页, and 玩法\'s 动作生成 and 视频动捕, open their place on 角色', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    const s = { ...STATE, plugins: ['motion_generation', 'motion_capture', 'dance'] } satisfies DesktopState;
    const level = actionItems(s, ['mmd_jile'], DANCES);
    expect(await runCmdAction(runs(level[1]), ctx(bridge, s))).toEqual({ kind: 'close' });
    expect(play).toHaveBeenCalledWith({ start: 0 });
    const play2 = playItems(s);
    for (const i of [danceItems(s, [], DANCES)[7], play2[1], play2[2]]) expect(await runCmdAction(runs(i), ctx(bridge, s))).toEqual({ kind: 'close' });
    expect(openMain.mock.calls.map((c) => c[0])).toEqual([
      expect.stringMatching(/^\/character\?pane=mmd/),
      expect.stringMatching(/^\/character\?pane=motion&view=generate/),
      expect.stringMatching(/^\/character\?pane=mmd&view=mocap/),
    ]);
  });

  it('a layer the page closed itself is dropped when native hides the panel', () => {
    const bridge = stackBridge();
    let send: (c: DesktopCommand) => void = () => {};
    let visible: (v: boolean) => void = () => {};
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      send = cb;
      return () => {};
    });
    vi.spyOn(bridge.window, 'onVisibility').mockImplementation((cb) => {
      visible = cb;
      return () => {};
    });
    mount('#/cmd?still=1');
    const root = document.querySelector('[data-surface-root="cmd"]');
    flush(() => send({ kind: 'open', mode: 'ring' }));
    flush(() => visible(true));
    expect(root?.childElementCount).toBe(1);
    flush(() => visible(false));
    expect(root?.childElementCount).toBe(0);
  });

  it('The shell\'s ringPointer lights the slot under the held right button, and its release runs that slot', async () => {
    const bridge = stackBridge();
    const openMain = vi.spyOn(bridge.window, 'openMain');
    const listeners = new Set<(c: DesktopCommand) => void>();
    vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    });
    const push = (c: DesktopCommand) => flush(async () => listeners.forEach((cb) => cb(c)));
    mount('#/cmd?still=1');
    await push({ kind: 'open', mode: 'ring', at: { x: 260, y: 260 } });
    await screen.findByRole('menu', { name: '角色的轮盘' });
    // jsdom lays nothing out: the wheel's centre is at 0,0.
    await push({ kind: 'ringPointer', phase: 'move', x: -57, y: 57 });
    expect(document.querySelector('[role="menuitem"][data-sel]')?.getAttribute('aria-label')).toMatch(/^6 /);
    await push({ kind: 'ringPointer', phase: 'up', x: -57, y: 57, ms: 400 });
    await waitFor(() => expect(openMain).toHaveBeenCalledWith(expect.stringMatching(/^\/chat/)));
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

  it('a pick with a receipt hands it to her bubble through desktop.notice and closes the wheel, no toast on the panel', async () => {
    const bridge = stackBridge();
    const notice = vi.spyOn(bridge.desktop, 'notice');
    const close = vi.spyOn(bridge.window, 'close');
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '2' }));
    await flush(async () => fireEvent.keyDown(screen.getByRole('menu', { name: '角色的轮盘' }), { key: '1' }));
    await waitFor(() => expect(notice.mock.calls).toEqual([[expect.stringContaining('免打扰已开启')]]));
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('menu', { name: '角色的轮盘' })).toBeNull();
  });

  it('送礼物 at 7 says why it cannot play, and 7 runs nothing', async () => {
    const bridge = stackBridge();
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue([{ id: 'wave', label: '挥手', enabled: true }]);
    const action = vi.spyOn(bridge.desktop, 'action');
    mount('#/cmd?still=1');
    await screen.findByRole('menu', { name: '角色的轮盘' });
    await flush(async () => {});
    const wheel = screen.getByRole('menu', { name: '角色的轮盘' });
    await waitFor(() => expect(within(wheel).getByRole('menuitem', { name: /^7 送礼物/ }).getAttribute('aria-disabled')).toBe('true'));
    await flush(async () => fireEvent.keyDown(wheel, { key: '7' }));
    expect(wheel.textContent).toContain('当前角色尚未导入原作赠礼动作');
    expect(action).not.toHaveBeenCalled();
  });

  it('停止 stops her play through native with a receipt; a setlist dance plays her list from it, any other plays alone; a pose goes to native, 自动 with none', async () => {
    const bridge = stackBridge();
    const action = vi.spyOn(bridge.desktop, 'action');
    const play = vi.spyOn(bridge.avatar, 'playPlaylist');
    const alone = vi.spyOn(bridge.avatar, 'playAction').mockResolvedValue();
    const playing = { ...STATE, playing: 'mmd_lamb' };
    const stop = wheelItems(playing, Date.now(), DANCES)[0];
    expect(await runCmdAction(runs(stop), ctx(bridge, playing))).toEqual({ kind: 'receipt', tone: 'success', text: '动作已停止' });
    const [first, other] = danceItems(STATE, ['mmd_gone', 'mmd_jile'], DANCES);
    play.mockResolvedValueOnce({ ok: true });
    expect(await runCmdAction(runs(first), ctx(bridge))).toEqual({ kind: 'close' });
    expect(play).toHaveBeenCalledWith({ start: 1 });
    play.mockResolvedValueOnce({ ok: false, reason: 'not_started' });
    expect(await runCmdAction(runs(first), ctx(bridge))).toMatchObject({ kind: 'receipt', tone: 'danger', text: '极乐净土 未能播放：角色未响应播放请求' });
    expect(await runCmdAction(runs(other), ctx(bridge))).toEqual({ kind: 'close' });
    expect(alone.mock.calls).toEqual([['mmd_love', 1]]);
    expect(play).toHaveBeenCalledTimes(2);
    const [auto, , , sit] = poseItems({ ...STATE, poses: POSES });
    expect(await runCmdAction(runs(sit), ctx(bridge))).toEqual({ kind: 'close' });
    expect(await runCmdAction(runs(auto), ctx(bridge))).toEqual({ kind: 'close' });
    expect(action.mock.calls).toEqual([['stopPlay'], ['pose', 'pose_sit'], ['pose', undefined]]);
  });

  it('an input open shows nothing on the cmd page', async () => {
    stackBridge();
    mount('#/cmd?mode=input&still=1');
    await flush(async () => {});
    await flush(async () => {});
    expect(document.querySelector('[data-surface-root="cmd"]')?.childElementCount).toBe(0);
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('快速输入 under the bubble', () => {
  async function openInput() {
    mount('#/bubble?mode=input&still=1');
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: '你好' } });
    return box as HTMLTextAreaElement;
  }

  it('sends through desktop.say, never POST /say, and never reads /desktop/input', async () => {
    const bridge = stackBridge();
    const request = vi.spyOn(bridge.agentd, 'request');
    const say = vi.spyOn(bridge.desktop, 'say');
    const box = await openInput();
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith({ text: '你好', attachWindow: false, noMemory: false, surface: 'quick_input' });
    await waitFor(() => expect(document.querySelector('[data-comm-log]')?.textContent).toContain('你好'));
    const paths = request.mock.calls.map((c) => c[1]);
    expect(paths).not.toContain('/say');
    expect(paths.some((p) => p.startsWith('/desktop/input'))).toBe(false);
  });

  it('⏎ while an input method composes does not send', async () => {
    const bridge = stackBridge();
    const say = vi.spyOn(bridge.desktop, 'say');
    const box = await openInput();
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(say).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 80));
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('a sent line goes into the log at once; the box starts afresh and native keeps the key away', async () => {
    const bridge = stackBridge();
    const releaseKey = vi.spyOn(bridge.window, 'releaseKey');
    const box = await openInput();
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    await waitFor(() => expect(document.querySelector('[data-comm-log]')?.textContent).toContain('你好'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByRole('status')).toBeNull();
    expect(releaseKey).not.toHaveBeenCalled();
  });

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
    expect(say).toHaveBeenLastCalledWith({ text: '你好', attachWindow: false, noMemory: false, surface: 'quick_input' });
  });

  it('a refusal reads as the sentence for agentd\'s code, never the code', async () => {
    const bridge = stackBridge();
    const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel', status: 503, code: 'product_login_required' });
    const box = await openInput();
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    const kernel = (await screen.findByRole('alert')).textContent ?? '';
    expect(kernel).toContain('内核尚未在应用内登录，请前往「设置 › AI 引擎」登录后重试');
    expect(kernel).not.toContain('product_login_required');
    say.mockResolvedValue({ ok: false, reason: 'rejected', status: 409, code: 'ambiguous_task' });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('发送失败：存在多个运行中的任务，请前往「每日简报」或「任务」页面停止'));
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

  it('opens as 未配置可用模型 when the chat kernel is not ready, though the main one is', async () => {
    const bridge = stackBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: 'GET', path: string, body?: unknown) => {
      const r = await read(method, path, body);
      if (!path.startsWith('/character/runtime')) return r;
      const w = r.body as WireRuntimePublic;
      return { ...r, body: { ...w, ready: true, error: null, routes: { ...w.routes, chat: { ...w.routes.chat, follows_main: false, ready: false, error: 'acp_agent_missing' } } } };
    }) as typeof bridge.agentd.request);
    await openInput();
    expect(await screen.findByText('未配置可用模型')).toBeTruthy();
    expect(screen.getByText('尚未选择 ACP 智能体，请前往「设置 › AI 引擎」选择')).toBeTruthy();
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
