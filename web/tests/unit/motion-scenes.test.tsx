// 动作编排 opened on the occasions: what the user sets there is kept by the shell and read back from it.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { CharacterPage } from '../../src/pages/character/Page';
import { sceneLine, sceneName } from '../../src/pages/character/graph/layout';
import type { Pool } from '../../src/pages/character/graph/pools';
import { setNavRouter } from '../../src/shell/nav';
import { FIDGET, IDLE, PAT, PONDER, PONDER_END, PONDER_LOOP, THINK, WAVE, click, mountScenes, nodes } from './graphPage';
import { isDisabled, whyOff } from './dom';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset } from './plugins';

const SIT_DOWN = 'sit_down_a';
let bridge: AgenticComplexBridge;
let played: MockInstance<AgenticComplexBridge['avatar']['preview']['sequence']>;
/** Where the stage is; all zero while it is out of view. */
let at: DOMRect;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  played = vi.spyOn(bridge.avatar.preview, 'sequence');
  vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
  at = new DOMRect(0, 60, 300, 260);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-preview-stage') ? at : new DOMRect();
  });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const list = () => screen.getByRole('navigation', { name: '场合' });
const open = (name: string) => click(within(list()).getByRole('button', { name: new RegExp(`^${name}`) }));
const card = (clip: string) => document.querySelector<HTMLElement>(`[data-scene-motions] [data-entry="${clip}"]`)!;
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-scene-motions] [data-entry]')].map((e) => e.dataset.entry);
const pools = async () => (await bridge.avatar.motionOverrides.get('si')).pools;
const more = async (clip: string, item: string) => {
  await click(within(card(clip)).getByRole('button', { name: /的更多操作$/ }));
  await click(screen.getByRole('menuitem', { name: new RegExp(`^${item}`) }));
};
const found = (selector: string) =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(selector);
    expect(el).not.toBeNull();
    return el!;
  });
const picker = () => document.querySelector<HTMLElement>('[data-motion-picker]')!;
const offered = () => [...picker().querySelectorAll<HTMLElement>('[data-pick]')].map((e) => e.dataset.pick);
const offer = (clip: string) => within(picker().querySelector<HTMLElement>(`[data-pick="${clip}"]`)!);
const find = (text: string) => act(async () => void fireEvent.change(within(picker()).getByRole('textbox'), { target: { value: text } }));
/** Leaves the page and opens it again, so what shows is what was kept. */
const again = async (view: { unmount: () => void }, scene: string) => {
  view.unmount();
  const next = await mountScenes();
  await open(scene);
  return next;
};

it('opens on the occasions in groups of the user without drawing the wiring, and finds one by a motion of it', async () => {
  await mountScenes();
  expect(document.querySelectorAll('[data-node]')).toHaveLength(0);
  expect(within(list()).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['和你互动', '角色在说话', '你在工作', '平时']);
  const work = within(list()).getByRole('group', { name: '你在工作' });
  expect(within(work).getAllByRole('img').map((n) => n.getAttribute('aria-label'))).toEqual(['2 个动作', '1 个动作']);
  expect(within(list()).queryByText('坐下')).toBeNull();
  await act(async () => void fireEvent.change(within(list()).getByRole('textbox'), { target: { value: '挥手' } }));
  expect(within(list()).getAllByRole('button', { name: /挥手/ })).toHaveLength(2);
  await click(within(list()).getAllByRole('button', { name: /挥手/ })[0]!);
  expect(cards()).toEqual([WAVE]);
});

it('keeps how often a motion comes, and gives it back to her pack', async () => {
  const view = await mountScenes();
  await open('思考中');
  await act(async () => void fireEvent.change(within(card(THINK)).getByRole('slider'), { target: { value: '9' } }));
  await waitFor(async () => expect(await pools()).toEqual({ 'session.thinking': [{ clip: THINK, weight: 10 }, { clip: PONDER, weight: 2 }] }));
  await again(view, '思考中');
  expect(within(card(THINK)).getByText('83%')).toBeTruthy();
  await click(screen.getByRole('button', { name: '恢复默认' }));
  await waitFor(async () => expect(await pools()).toEqual({}));
  expect(within(card(THINK)).getByText('33%')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '恢复默认' })).toBeNull();
});

it('puts another motion in the place of one, as often as it came', async () => {
  const view = await mountScenes();
  await open('思考中');
  await more(PONDER, '换掉');
  await click(offer(FIDGET).getByRole('button'));
  await click(offer(FIDGET).getByRole('button', { name: '换成这个' }));
  await waitFor(async () => expect(await pools()).toEqual({ 'session.thinking': [{ clip: THINK, weight: 1 }, { clip: FIDGET, weight: 2 }] }));
  await again(view, '思考中');
  expect(cards()).toEqual([THINK, FIDGET]);
});

it('takes a motion out of one occasion only, and never the last one', async () => {
  await mountScenes();
  await open('思考中');
  await more(THINK, '从这里拿掉');
  await waitFor(async () => expect(await pools()).toEqual({ 'session.thinking': [{ clip: PONDER, weight: 2 }] }));
  await more(PONDER, '从这里拿掉');
  expect(await pools()).toEqual({ 'session.thinking': [{ clip: PONDER, weight: 2 }] });
});

it('switches a motion off for every occasion and on again', async () => {
  const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
  const view = await mountScenes();
  await open('开心');
  await more(WAVE, '关掉');
  expect(set).toHaveBeenLastCalledWith('si', { wave: false });
  await again(view, '打招呼');
  await waitFor(() => expect(within(card(WAVE)).getByText('已关，不会做')).toBeTruthy());
  await click(within(card(WAVE)).getByRole('button', { name: '打开' }));
  expect(set).toHaveBeenLastCalledWith('si', { wave: true });
  await waitFor(() => expect(within(card(WAVE)).getByRole('button', { name: '试一下「挥手」' })).toBeTruthy());
});

it('plays a motion on the stage before it goes into an occasion of her speech, and keeps it there', async () => {
  const view = await mountScenes();
  await open('开心');
  await click(screen.getByRole('button', { name: '放一个动作' }));
  expect(offered()).not.toContain(WAVE);
  await find('托腮');
  expect(offered()).toEqual([THINK]);
  await click(offer(THINK).getByRole('button'));
  await waitFor(() => expect(played).toHaveBeenLastCalledWith({ clips: [THINK], blend_s: [] }));
  expect(await pools()).toEqual({});
  await click(offer(THINK).getByRole('button', { name: '放进来' }));
  await waitFor(async () => expect(await pools()).toEqual({ 'talk.happy': [{ clip: WAVE, weight: 1 }, { clip: THINK, weight: 1 }] }));
  await again(view, '开心');
  expect(cards()).toEqual([WAVE, THINK]);
});

it('sends a motion to the stage once she stands there, and only once though the stage leaves the view', async () => {
  const look = (rect: DOMRect) => act(async () => {
    at = rect;
    document.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 50));
  });
  await mountScenes();
  await open('思考中');
  await look(new DOMRect());
  await click(within(card(THINK)).getByRole('button', { name: /^试一下/ }));
  await look(new DOMRect());
  expect(played).not.toHaveBeenCalled();
  await look(new DOMRect(0, 60, 300, 260));
  await waitFor(() => expect(played).toHaveBeenCalledExactlyOnceWith({ clips: [THINK], blend_s: [] }));
  await look(new DOMRect());
  await look(new DOMRect(0, 60, 300, 260));
  expect(played).toHaveBeenCalledTimes(1);
  expect(within(card(THINK)).getByRole('button', { name: '停下' })).toBeTruthy();
});

it('keeps the way to stop a motion for as long as the shell still plays it after the stage was out of view', async () => {
  const shows = vi.mocked(bridge.avatar.preview.show);
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const look = async (rect: DOMRect) => {
    at = rect;
    document.dispatchEvent(new Event('scroll'));
    await pass(50);
  };
  const stops = () => within(card(THINK)).queryByRole('button', { name: '停下' }) !== null;
  const length = MOTION_GRAPH.clips.find((c) => c.name === THINK)!.length_s * 1000;
  const inView = at;
  // From before the page opens: a frame it asked the real clock for would hold back every later look at the stage.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await mountScenes();
    await open('思考中');
    vi.setTimerTickMode('manual');
    await look(inView);
    await click(within(card(THINK)).getByRole('button', { name: /^试一下/ }));
    await pass(0.4 * length);
    await look(new DOMRect());
    await pass(0.4 * length);
    await look(inView);
    await pass(0.3 * length);
    expect(stops()).toBe(true);
    await pass(0.4 * length);
    expect(stops()).toBe(false);
    const { request = 0 } = shows.mock.lastCall![0];
    await click(within(card(THINK)).getByRole('button', { name: /^试一下/ }));
    await pass(0.4 * length);
    await look(new DOMRect());
    await pass(length);
    expect(stops()).toBe(false);
    await look(inView);
    expect(shows.mock.lastCall![0].request).toBe(request + 1);
  } finally {
    vi.useRealTimers();
  }
});

it('ends a motion under way once her character is being switched, and does not start it after', async () => {
  const view = await mountScenes();
  await open('思考中');
  await click(screen.getByRole('button', { name: '放一个动作' }));
  await click(offer(WAVE).getAllByRole('button')[0]!);
  await waitFor(() => expect(played).toHaveBeenCalledTimes(1));
  await view.now({ switching: true });
  await click(offer(PAT).getAllByRole('button')[0]!);
  await view.now({});
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(played).toHaveBeenCalledTimes(1);
});

it('names which part each motion is where several have one name', async () => {
  const wave = MOTION_GRAPH.clips.find((c) => c.name === WAVE)!;
  const pat = MOTION_GRAPH.clips.find((c) => c.name === PAT)!;
  Object.assign(wave, { part: 'start' });
  Object.assign(pat, { part: 'end', title: '挥手' });
  try {
    await mountScenes();
    await open('思考中');
    await click(screen.getByRole('button', { name: '放一个动作' }));
    const names = [WAVE, PAT].map((clip) => offer(clip).getByText(/^挥手/).textContent);
    expect(new Set(names).size).toBe(2);
  } finally {
    Object.assign(wave, { part: undefined });
    Object.assign(pat, { part: undefined, title: PAT });
  }
});

it('plays nothing in the place of a motion taken out before it came to the stage, and stops one taken out while it plays', async () => {
  const shows = vi.mocked(bridge.avatar.preview.show);
  const look = (rect: DOMRect) => act(async () => {
    at = rect;
    document.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 50));
  });
  await mountScenes();
  await open('思考中');
  await look(new DOMRect());
  await click(within(card(THINK)).getByRole('button', { name: /^试一下/ }));
  await more(THINK, '从这里拿掉');
  await look(new DOMRect(0, 60, 300, 260));
  expect(played).not.toHaveBeenCalled();
  await click(screen.getByRole('button', { name: '撤销' }));
  await look(at);
  expect(played).not.toHaveBeenCalled();
  await click(within(card(THINK)).getByRole('button', { name: /^试一下/ }));
  await waitFor(() => expect(played).toHaveBeenCalledExactlyOnceWith({ clips: [THINK], blend_s: [] }));
  const { request = 0 } = shows.mock.lastCall![0];
  await more(THINK, '从这里拿掉');
  await waitFor(() => expect(shows.mock.lastCall![0].request).toBe(request + 1));
  expect(played).toHaveBeenCalledTimes(1);
});

it('does not put in twice, or in the place of one that is gone, what an undo changed under the choice', async () => {
  await mountScenes();
  await open('思考中');
  await more(THINK, '从这里拿掉');
  await click(screen.getByRole('button', { name: '放一个动作' }));
  await find('托腮');
  await click(offer(THINK).getByRole('button'));
  await click(screen.getByRole('button', { name: '撤销' }));
  const take = offer(THINK).getByRole('button', { name: '放进来' });
  expect([isDisabled(take), whyOff(take)]).toEqual([true, '已经有了']);
  await find('');
  await click(offer(FIDGET).getByRole('button'));
  await click(offer(FIDGET).getByRole('button', { name: '放进来' }));
  await more(FIDGET, '换掉');
  expect(picker()).not.toBeNull();
  await click(screen.getByRole('button', { name: '撤销' }));
  expect(picker()).toBeNull();
  await click(screen.getByRole('button', { name: '重做' }));
  expect(picker()).toBeNull();
});

it('offers neither a try, the wiring, the desktop nor a switch of a motion she no longer has', async () => {
  await bridge.avatar.motionOverrides.set('si', MOTION_GRAPH.package_key, { pools: { 'session.thinking': [{ clip: THINK, weight: 1 }, { clip: 'gone_a', weight: 1 }] }, blend_in: {} });
  await mountScenes();
  await open('思考中');
  expect(within(card('gone_a')).getByRole('button', { name: /^试一下/ }).getAttribute('aria-disabled')).toBe('true');
  await click(within(card('gone_a')).getByRole('button', { name: /的更多操作$/ }));
  expect(screen.getByRole('menuitem', { name: /^看接线/ }).getAttribute('aria-disabled')).toBe('true');
  expect(screen.queryByRole('menuitem', { name: /^关掉/ })).toBeNull();
  await click(card('gone_a').querySelector('[aria-pressed]')!);
  const desk = screen.getByRole('button', { name: '桌面试播' });
  expect([isDisabled(desk), whyOff(desk)]).toEqual([true, '她没有这个动作']);
});

it('says of a motion to put in that it is switched off', async () => {
  await bridge.avatar.setActionSwitches('si', { wave: false });
  await mountScenes();
  await open('思考中');
  await click(screen.getByRole('button', { name: '放一个动作' }));
  await waitFor(() => expect(offer(WAVE).getByText('已关，不会做')).toBeTruthy());
  expect(offer(FIDGET).queryByText('已关，不会做')).toBeNull();
});

it('says why a motion asked for by name cannot go in, and offers it no key', async () => {
  await mountScenes();
  await open('开心');
  await click(screen.getByRole('button', { name: '放一个动作' }));
  expect(offered()).not.toContain(SIT_DOWN);
  await find(SIT_DOWN);
  expect(offer(SIT_DOWN).queryByRole('button')).toBeNull();
  expect(offer(SIT_DOWN).getByText('播完回不到原来的姿势')).toBeTruthy();
});

it('plays the whole way from her stance and back, and opens the wiring on the motion', async () => {
  await mountScenes();
  await open('思考中');
  await click(within(card(PONDER)).getByRole('button', { pressed: false }));
  await click(screen.getByRole('button', { name: '从站姿演一遍' }));
  await waitFor(() => expect(played.mock.lastCall![0].clips).toEqual([IDLE, PONDER, PONDER_LOOP, PONDER_END, IDLE]));
  await more(PONDER, '看接线');
  const on = nodes().filter((n) => n.getAttribute('aria-pressed') === 'true');
  expect(on.map((n) => n.dataset.node)).toEqual([expect.stringMatching(/^seg\/ponder_start\/ponder_start/)]);
});

it('asks which occasion a motion of hers is for, and puts it in the one picked', async () => {
  await mountScenes(undefined, { put: 'wave' });
  const asked = await found('[data-scene-ask]');
  expect(within(asked).getByText('把「挥手」放进哪个场合？')).toBeTruthy();
  expect(asked.querySelector('[data-scene="talk.happy"] button')).toBeNull();
  await click(within(asked).getByRole('button', { name: /^点击头顶/ }));
  await waitFor(async () => expect(await pools()).toEqual({ 'click.head': [{ clip: PAT, weight: 1 }, { clip: WAVE, weight: 1 }] }));
  expect(cards()).toEqual([PAT, WAVE]);
});

it('takes a motion she made from 生成 into an occasion, and into her table on the way', async () => {
  pluginsOn('motion_generation');
  const add = vi.spyOn(bridge.character, 'addHerMotion');
  const { router } = mountPage(CharacterPage, '/?still=1&pane=generate');
  setNavRouter(router);
  const row = await found('[data-her-motion]');
  const { id, name } = { id: row.dataset.herMotion!, name: row.querySelector('[title]')!.textContent! };
  await click(within(row).getByRole('button'));
  await click(within(row).getByRole('button', { name: '放进…' }));
  await screen.findByText(`把「${name}」放进哪个场合？`);
  expect(add).toHaveBeenCalledExactlyOnceWith('si', id, name);
  const asked = document.querySelector<HTMLElement>('[data-scene-ask]')!;
  await click(asked.querySelector('[data-scene="click.cheek"] button')!);
  await waitFor(async () => expect(await pools()).toEqual({ 'click.cheek': [{ clip: `imported_generated_${id}`, weight: 1 }] }));
  expect(within(card(`imported_generated_${id}`)).getByText(name)).toBeTruthy();
});

it('shows what she does in an activity without a way to change it', async () => {
  await mountScenes();
  await click(within(within(list()).getByRole('group', { name: '你在工作' })).getAllByRole('button')[1]!);
  expect(cards()).toEqual([PONDER]);
  expect(screen.queryByRole('button', { name: '放一个动作' })).toBeNull();
});

it('names in words when she gestures on a model built from a file', () => {
  const pool = (kind: 'speech' | 'intent', key: string) => ({ ...MOTION_GRAPH.pools.find((p) => p.key === 'click.head')!, kind, key }) as Pool;
  for (const p of [pool('speech', 'speech.gesture'), pool('intent', 'intent.explain'), pool('intent', 'intent.offer')]) expect(sceneName(p) + sceneLine(p)).not.toMatch(/gesture|explain|offer/);
});
