import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ActionProgress, MmdEntry } from '../../src/bridge';
import type { DanceBarState } from '../../src/bridge/overlays';
import { DanceRoot } from '../../src/surfaces/desktop/DanceRoot';
import { isDisabled, whyOff } from './dom';
import { stubMatchMedia } from './mediaStub';

// The dance's bar on the desktop, the level's slider and the lists it opens, and the lyrics over it.

stubMatchMedia();
const STATE: DanceBarState = { id: 'mmd_a', title: '甲', previous: false, next: true, lyrics: null, bar: true, volume: 0.8, near: false, startsAt: null };
let push: (s: Partial<DanceBarState>) => Promise<void>, plays: (paused: boolean, at?: Partial<ActionProgress>) => Promise<void>, setVolume: ReturnType<typeof vi.fn>;
/** How far the key stands under the top of its page. */
let top = 180;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(300, top, 26, 26));
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let onState = (_: DanceBarState) => {};
  const progress = new Set<(p: ActionProgress | null) => void>();
  vi.spyOn(bridge.dance, 'onState').mockImplementation((cb) => ((onState = cb), () => {}));
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => (progress.add(cb), () => void progress.delete(cb)));
  setVolume = vi.spyOn(bridge.dance, 'setVolume').mockResolvedValue(undefined as never) as never;
  push = (s) => act(async () => onState({ ...STATE, ...s }));
  plays = (paused, at) => act(async () => progress.forEach((cb) => cb({ id: 'mmd_a', tS: 3, durationS: 60, paused, rate: 1, shiftS: 0, part: null, ...at })));
  render(<DanceRoot />);
  await push({});
  await plays(false);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  top = 180;
});
const run = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const on = () => screen.getByRole('region', { name: '舞蹈播放条', hidden: true }).hasAttribute('data-on');
const key = () => screen.getByRole('button', { name: /^舞蹈音量/, hidden: true });
const slider = () => screen.queryByRole<HTMLInputElement>('slider', { name: '舞蹈音量' });

it('shows as a dance begins, near the pointer and while paused, and hides otherwise', async () => {
  expect(on()).toBe(true);
  await run(3100);
  expect(on()).toBe(false);
  await push({ near: true });
  expect(on()).toBe(true);
  await push({});
  expect(on()).toBe(false);
  await plays(true);
  expect(on()).toBe(true);
});

it('says why the key to the dance before or after is off', async () => {
  const side = (name: string) => screen.getByRole('button', { name, hidden: true });
  expect([isDisabled(side('下一支')), isDisabled(side('上一支')), whyOff(side('上一支'))]).toEqual([false, true, '前面没有舞蹈了']);
  await push({ previous: true, next: false });
  expect([isDisabled(side('上一支')), whyOff(side('下一支'))]).toEqual([false, '后面没有舞蹈了']);
});

it('hides after a press on it that was let go outside the window', async () => {
  await run(3100);
  await push({ near: true });
  fireEvent.pointerDown(screen.getByRole('slider', { name: '播放进度' }), { buttons: 1 });
  await push({});
  await act(async () => void fireEvent.pointerMove(window, { buttons: 1 }));
  expect(on()).toBe(true);
  await act(async () => void fireEvent.pointerMove(window, { buttons: 0 }));
  expect(on()).toBe(false);
});

it('stays while a control of it is held or the slider is open, which closes a moment after the pointer left it or at a press elsewhere', async () => {
  await push({ near: true });
  await run(3100);
  fireEvent.pointerDown(screen.getByRole('slider', { name: '播放进度' }), { button: 1 });
  await push({});
  expect(on()).toBe(true);
  await act(async () => void fireEvent.pointerUp(window));
  expect(on()).toBe(false);

  await push({ near: true });
  for (const close of [
    async () => { fireEvent.pointerLeave(key().parentElement!); expect(slider()).not.toBeNull(); await run(1000); },
    async () => void fireEvent.pointerDown(document.body),
    async () => void fireEvent.keyDown(document.body, { key: 'Escape' }),
    async () => void fireEvent.click(key()),
  ]) {
    await act(async () => void fireEvent.click(key()));
    await push({});
    expect([on(), key().getAttribute('aria-expanded'), document.activeElement]).toEqual([true, 'true', slider()]);
    await act(close);
    expect([on(), slider()]).toEqual([false, null]);
    await push({ near: true });
  }
});

/** The rows of the lines that show, and how much of each word is sung. */
const line = () => [...document.querySelectorAll('[data-lyrics] > :not([data-out]) > * > *')].map((row) => row.firstElementChild!.textContent);
const sung = () => [...document.querySelectorAll<HTMLElement>('[data-lyrics] > :not([data-out]) [aria-hidden] > *')].map((w) => Math.round(parseFloat(w.style.getPropertyValue('--sung'))));
const LYRICS: DanceBarState['lyrics'] = { offsetS: 1, lines: [
  { from: 5, to: 6, rows: [{ text: 'あい', words: [[5, 5.4, 'あ'], [5.4, 6, 'い']] }, { text: 'love' }] }, { from: 7, to: 8, rows: [{ text: 'つぎ' }] }, { from: 8, to: null, rows: [{ text: 'end' }] }] };

it('shows each line of the lyrics when it is sung, between the reports and at the speed of the play, also where the bar is switched off', async () => {
  await push({ lyrics: LYRICS, bar: false });
  expect([screen.queryByRole('region', { name: '舞蹈播放条', hidden: true }), line()]).toEqual([null, []]);
  await plays(false, { tS: 3.8 });
  await run(180);
  expect(line()).toEqual([]);
  await run(40);
  expect(line()).toEqual(['あい', 'love']);
  // Late on its way, a report does not take the words back; one from another place moves them.
  await run(180);
  expect(sung()).toEqual([50, 0]);
  await plays(false, { tS: 4.15 });
  expect(sung()).toEqual([50, 0]);
  await plays(false, { tS: 5.8, rate: 2 });
  expect(line()).toEqual([]);
  await run(110);
  expect(line()).toEqual(['つぎ']);
  await run(500);
  expect(line()).toEqual(['end']);
  await plays(true, { tS: 4.7 });
  await run(2000);
  expect([line(), sung()]).toEqual([['あい', 'love'], [100, 50]]);
  await plays(true, { tS: 4.7, shiftS: 1.5 });
  expect(line()).toEqual(['つぎ']);
});

it('follows a small shift of the music at once, and shows nothing of a second of the song before', async () => {
  await push({ lyrics: LYRICS });
  await plays(false, { tS: 4.2 });
  expect(sung()[0]).toBe(50);
  await plays(false, { tS: 4.2, shiftS: -0.05 });
  expect(sung()[0]).toBe(38);
  // The next song, which has a line at the second the last one ended at.
  await push({ id: 'mmd_b', lyrics: { offsetS: 0, lines: [{ from: 4, to: 9, rows: [{ text: 'wrong' }] }] } });
  await plays(false, { id: 'mmd_b', tS: 0 });
  expect(document.querySelector('[data-lyrics]')!.textContent).not.toContain('wrong');
});

it('keeps a line that is still sung over the next one that is already there', async () => {
  await push({ lyrics: { offsetS: 0, lines: [{ from: 1, to: 5, rows: [{ text: 'ab', words: [[1, 4, 'a'], [4, 5, 'b']] }] }, { from: 4, to: 8, rows: [{ text: 'cd' }, { text: 'sub' }] }] } });
  await plays(false, { tS: 3.9 });
  expect(line()).toEqual(['ab']);
  await run(620);
  expect([line(), sung()[0]]).toEqual([['ab', 'cd', 'sub'], 100]);
  expect(sung()[1]).toBeGreaterThan(40);
  const next = screen.getByText('cd');
  await run(500);
  expect(line()).toEqual(['cd', 'sub']);
  expect(screen.getAllByText('cd')).toContain(next);
});

it('shows a line whole at once under reduced motion', async () => {
  document.body.setAttribute('data-reduce-motion', '');
  await push({ lyrics: LYRICS });
  await plays(true, { tS: 4.1 });
  expect([line(), sung()]).toEqual([['あい', 'love'], []]);
  await plays(true, { tS: 6.1 });
  expect([line(), document.querySelector('[data-out]')]).toEqual([['つぎ'], null]);
  document.body.removeAttribute('data-reduce-motion');
});

it('shows the lines of a file of any length', async () => {
  await push({ lyrics: { offsetS: 0, lines: Array.from({ length: 100_000 }, (_, i) => ({ from: i, to: i + 1, rows: [{ text: `${i}` }] })) } });
  await plays(true, { tS: 4.1 });
  expect(line()).toEqual(['4']);
});

it('takes no click while it is hidden, also under reduced motion, where no transition tells of it', async () => {
  // As DanceRoot.module.css hides it.
  document.head.innerHTML = '<style>section:not([data-on]) { visibility: hidden }</style>';
  const regions = vi.spyOn(window.agenticComplex!.window, 'setInteractiveRegions');
  await run(3100);
  expect(regions.mock.calls.at(-1)?.[0]).toEqual([]);
  await push({ near: true });
  expect(regions.mock.calls.at(-1)?.[0]).toHaveLength(1);
  document.head.innerHTML = '';
});

it('keeps the slider open when a drag that left it comes back before it ends', async () => {
  await act(async () => void fireEvent.click(key()));
  const level = key().parentElement!;
  const drag = async (...ends: (() => unknown)[]) => {
    for (const end of ends) await act(async () => void end());
    await run(1000);
  };
  const out = () => fireEvent.pointerLeave(level, { buttons: 1 }), up = () => fireEvent.pointerUp(window);
  await drag(out, () => fireEvent.pointerEnter(level), up);
  expect(slider()).not.toBeNull();
  await drag(out, up);
  expect(slider()).toBeNull();
});

it('moves the level by the arrow keys and says when it is off; near the top of the page the slider opens downward', async () => {
  await push({ near: true });
  await act(async () => void fireEvent.click(key()));
  expect([slider()!.getAttribute('aria-orientation'), slider()!.closest('[data-side]')!.getAttribute('data-side')]).toEqual(['vertical', 'above']);
  await act(async () => void fireEvent.keyDown(slider()!, { key: 'ArrowUp' }));
  expect(setVolume).toHaveBeenLastCalledWith(0.81);
  await act(async () => void fireEvent.keyDown(slider()!, { key: 'Home' }));
  expect(setVolume).toHaveBeenLastCalledWith(0);
  await push({ near: true, volume: 0 });
  expect([key().getAttribute('aria-label'), key().getAttribute('data-icon')]).toEqual(['舞蹈音量：已静音', 'muted']);
  await act(async () => void fireEvent.click(key()));
  top = 20;
  await act(async () => void fireEvent.click(key()));
  expect(slider()!.closest('[data-side]')!.getAttribute('data-side')).toBe('below');
});

const drawn = vi.hoisted(() => ({ made: [] as { subContent: string; fonts: Uint8Array[] }[], at: [] as number[], gone: 0, fails: false }));
vi.mock('jassub', () => ({ default: class {
  ready = drawn.fails ? Promise.reject(new Error('unreadable')) : Promise.resolve();
  constructor(options: { subContent: string; fonts: Uint8Array[] }) { drawn.made.push(options); }
  manualRender({ mediaTime }: { mediaTime: number }) { drawn.at.push(mediaTime); return Promise.resolve(); }
  destroy() { drawn.gone += 1; return Promise.resolve(); }
} }));

it('draws an effect file with its fonts at the second that is heard, each frame while she dances, and lets it go with the dance', async () => {
  const asked: string[] = [];
  // The chunk with the drawer, which loads in real time.
  await import('../../src/features/character/EffectLyrics');
  vi.stubGlobal('fetch', async (address: string) => (asked.push(address), new Response(address.endsWith('.ass') ? 'PlayResX: 1920\nPlayResY: 1080' : 'font')));
  const words = () => ({ script: 'a.ass', fonts: ['b.ttf'], offsetS: 1 });
  await plays(true, { tS: 4 });
  await push({ lyrics: words() });
  await vi.waitFor(async () => { await run(20); expect(drawn.at.length).toBeGreaterThan(0); });
  expect(asked.slice(0, 2)).toEqual(['/dance-lyrics/a.ass', '/dance-lyrics/b.ttf']);
  expect([drawn.made.length, drawn.made[0]!.subContent, drawn.made[0]!.fonts.length]).toEqual([1, 'PlayResX: 1920\nPlayResY: 1080', 2]);
  expect([...new Set(drawn.at)], 'paused').toEqual([5]);
  await push({ lyrics: words(), near: true });
  await plays(false, { tS: 6 });
  await run(500);
  expect(drawn.at.at(-1)).toBeGreaterThan(7.4);
  expect(drawn.at.at(-1)).toBeLessThan(7.6);
  expect(drawn.at.filter((t) => t >= 7).length, 'no more than 60 a second').toBeLessThanOrEqual(32);
  expect(drawn.made.length, 'a push of the bar makes nothing again').toBe(1);
  await push({ lyrics: null });
  expect(drawn.gone).toBe(1);
  vi.unstubAllGlobals();
});

it('draws an effect file without a font that is not there, and lets the drawer go at once when the file is not there or it cannot read it', async () => {
  const told = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (address: string) => new Response('x', { status: address.includes('gone') ? 404 : 200 }));
  Object.assign(drawn, { made: [], at: [], gone: 0 });
  await push({ lyrics: { script: 'a.ass', fonts: ['gone.ttf'], offsetS: 0 } });
  await plays(false, { tS: 1 });
  await vi.waitFor(async () => { await run(20); expect(drawn.at.length).toBeGreaterThan(0); });
  expect([drawn.made.length, drawn.made[0]!.fonts.length, told.mock.calls.length]).toEqual([1, 1, 1]);
  await push({ lyrics: null });
  Object.assign(drawn, { made: [], at: [], gone: 0 });
  told.mockClear();
  await push({ lyrics: { script: 'gone.ass', fonts: [], offsetS: 0 } });
  await vi.waitFor(async () => { await run(20); expect(told).toHaveBeenCalledTimes(1); });
  expect([drawn.made.length, drawn.at]).toEqual([0, []]);
  drawn.fails = true;
  await push({ lyrics: { script: 'b.ass', fonts: [], offsetS: 0 } });
  await vi.waitFor(async () => { await run(20); expect(told).toHaveBeenCalledTimes(2); });
  expect([drawn.gone, document.querySelector('canvas'), drawn.at]).toEqual([1, null, []]);
  drawn.fails = false;
  vi.unstubAllGlobals();
});

const SONG: MmdEntry = { id: 'mmd_a', title: '甲', durationS: 60, bgm: null, vocal: null, stage: null, lyrics: null, hasCamera: false, useCamera: true, ikOff: false, footIk: 'file', trim: null, faceWeight: 1, marks: [], importedAt: 0, hasFace: false, project: null, role: null, failed: {} };
const LIBRARY = ['甲', '乙', '丙', '丁'].map((title, i): MmdEntry => ({ ...SONG, id: `mmd_${'abcd'[i]}`, title }));

/** The lists over the strip as the shell opens and closes them; `mmd_a` plays from a queue of 甲 and 乙, and 上班 has 丙. */
async function lists(entries: MmdEntry[] = LIBRARY, state: Partial<DanceBarState> = {}) {
  const { dances, mmd, window: win } = window.agenticComplex!;
  // Chromium's answers with a promise.
  HTMLElement.prototype.scrollIntoView = vi.fn(async () => {}) as never;
  vi.spyOn(mmd, 'list').mockResolvedValue({ ok: true, entries });
  await dances.play({ ids: ['mmd_a', 'mmd_b'], from: 'all', start: 'mmd_a' });
  await dances.change({ op: 'create', id: 'work', name: '上班', ids: ['mmd_c'] });
  vi.spyOn(win, 'setContentSize').mockImplementation(({ height }) => void push({ ...state, open: height > 72 }));
  let changed = async (_library: number) => {};
  const { onChange } = dances;
  vi.spyOn(dances, 'onChange').mockImplementation((cb) => ((changed = (library) => act(async () => cb({ ...await dances.get(), library }))), onChange(cb)));
  const change = vi.spyOn(dances, 'change'), play = vi.spyOn(dances, 'play'), takeKey = vi.spyOn(win, 'takeKey');
  await click('展开列表');
  return { change, play, takeKey, win, changed };
}
const click = (name: string, role = 'button') => act(async () => void fireEvent.click(screen.getByRole(role, { name })));
/** The key of a dance's row, which plays it. */
const dance = (title: string) => within(screen.getByRole('list')).getByText(title).closest('button')!;
const press = (title: string) => act(async () => void fireEvent.click(dance(title)));
const rows = () => [...screen.getByRole('list').children].map((li) => li.querySelector('[title]')!.textContent);
const more = async (name: string, item: string) => {
  await click(`${name}：更多操作`);
  await click(item, 'menuitem');
};
const note = () => screen.getByRole('status').textContent;

it('takes a dance out of the favorites by one key of its menu', async () => {
  await lists();
  await click('上班 1', 'tab');
  await click('收藏', 'button');
  await click('收藏 1', 'tab');
  await click('丙：更多操作');
  expect(screen.getAllByRole('menuitem').map((i) => i.textContent).filter((x) => x!.includes('收藏'))).toEqual(['取消收藏']);
});

it('opens the queue over the strip, which stays; a press on a dance plays the queue from it, and one of another list plays that list', async () => {
  const { play } = await lists();
  await run(3100);
  expect([on(), rows(), screen.getByRole('button', { current: true })]).toEqual([true, ['甲', '乙'], dance('甲')]);
  await press('乙');
  await click('上班 1', 'tab');
  await press('丙');
  await click('全部 4', 'tab');
  await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '丁' } }));
  await press('丁');
  expect(play.mock.calls).toEqual([[{ start: 'mmd_b' }], [{ ids: ['mmd_c'], from: 'work', start: 'mmd_c' }], [{ ids: ['mmd_d'], from: 'all', start: 'mmd_d' }]]);
  await click('收起列表');
  expect(screen.queryByRole('list')).toBeNull();
});

it('shows a dance imported while the lists are open, and queues none she cannot play', async () => {
  const { play, changed } = await lists([LIBRARY[0]!, LIBRARY[1]!]);
  vi.mocked(window.agenticComplex!.mmd.list).mockResolvedValue({ ok: true, entries: [...LIBRARY.slice(0, 3), { ...LIBRARY[3]!, failed: { si: 'missing_bones' } }] });
  await act(async () => void (await window.agenticComplex!.dances.change({ op: 'add', to: 'work', ids: ['mmd_d'] })));
  await changed(1);
  await click('上班 2', 'tab');
  expect(rows()).toEqual(['丙', '丁']);
  await press('丙');
  expect(play).toHaveBeenLastCalledWith({ ids: ['mmd_c'], from: 'work', start: 'mmd_c' });
});

it('a dance is queued, kept in a list and taken out of one from its menu, each with a way back', async () => {
  await lists();
  const state = () => window.agenticComplex!.dances.get();
  await click('全部 4', 'tab');
  await more('丙', '下一支播放');
  expect([note(), (await state()).queue]).toEqual(['下一支播放「丙」撤销', ['mmd_a', 'mmd_c', 'mmd_b']]);
  await click('撤销');
  expect((await state()).queue).toEqual(['mmd_a', 'mmd_b']);
  await more('丁', '加到队列末尾');
  await more('丁', '加到队列末尾');
  expect([note(), (await state()).queue]).toEqual(['「丁」已经在「播放队列」里', ['mmd_a', 'mmd_b', 'mmd_d']]);
  await more('丁', '加入列表');
  await click('上班', 'menuitem');
  expect([note(), (await state()).lists[0]!.items]).toEqual(['「丁」已加入「上班」撤销', ['mmd_c', 'mmd_d']]);
  await click('上班 2', 'tab');
  await more('丁', '移出「上班」');
  expect(rows()).toEqual(['丙']);
  await click('收藏', 'button');
  expect((await state()).favorites).toEqual(['mmd_c']);
});

it('says why a dance does not play, that a list is empty and that the dances were not read', async () => {
  const her = await new Promise<string>((resolve) => void window.agenticComplex!.app.onRuntime((s) => resolve(s.character.current!)));
  const { play } = await lists(LIBRARY.map((e) => (e.id === 'mmd_b' ? { ...e, failed: { [her]: 'too_long' } } : e)));
  await press('乙');
  expect([note()?.startsWith('乙 未能播放：'), play.mock.calls]).toEqual([true, []]);
  const why = dance('乙').getAttribute('aria-description')!;
  expect(note()).toContain(why);
  expect(within(dance('乙')).getByText('乙').title, 'said before the press too').toBe(`乙\n${why}`);
  play.mockResolvedValue({ ok: false, reason: 'not_started' });
  await press('甲');
  expect(note()).toContain('未响应播放请求');
  await click('收藏 0', 'tab');
  expect(screen.getByText('「收藏」里还没有舞蹈')).toBeTruthy();
  await click('收起列表');
  vi.spyOn(window.agenticComplex!.mmd, 'list').mockResolvedValue({ ok: false, reason: 'busy', detail: '' });
  await click('展开列表');
  expect(screen.getByText(/^没读到舞蹈，收起再展开试试/)).toBeTruthy();
});

it('keeps what the newest read of the library says: an older answer changes nothing, and a read that works takes the error away', async () => {
  const { mmd } = window.agenticComplex!;
  const { changed } = await lists();
  await click('全部 4', 'tab');
  type Answer = Awaited<ReturnType<typeof mmd.list>>;
  const reads: ((a: Answer) => void)[] = [];
  vi.mocked(mmd.list).mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
  const answer = (i: number, a: Answer) => act(async () => reads[i]!(a));
  await changed(1);
  await answer(0, { ok: false, reason: 'busy', detail: '' });
  expect(screen.getByText(/^没读到舞蹈/)).toBeTruthy();
  await click('乙：更多操作');
  await changed(2);
  await changed(3);
  await answer(2, { ok: true, entries: [LIBRARY[0]!, { ...LIBRARY[1]!, failed: { si: 'missing_bones' } }] });
  await answer(1, { ok: true, entries: LIBRARY });
  expect([screen.queryByText(/^没读到舞蹈/), rows()]).toEqual([null, ['甲', '乙']]);
  expect(isDisabled(screen.getByRole('menuitem', { name: /^下一支播放/ })), 'the open menu follows').toBe(true);
});

it('finds a dance by its project, as the library does', async () => {
  await lists([...LIBRARY.slice(0, 3), { ...LIBRARY[3]!, project: '远星' }]);
  await click('全部 4', 'tab');
  await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '远星' } }));
  expect(rows()).toEqual(['丁']);
});

it('plays a dance only once the change made before it is in', async () => {
  const { change, play } = await lists();
  const { dances } = window.agenticComplex!;
  const state = await dances.get();
  let read = () => {};
  vi.spyOn(dances, 'get').mockImplementationOnce(() => new Promise((resolve) => (read = () => resolve(state))));
  await more('乙', '移出「播放队列」');
  await click('全部 4', 'tab');
  await press('乙');
  expect(play).not.toHaveBeenCalled();
  await act(async () => read());
  expect(change.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
  expect((await dances.get()).queue).toContain('mmd_b');
});

it('leaves out a dance that still waits for a change once another is picked or she is stopped', async () => {
  const { play } = await lists();
  const { dances, avatar } = window.agenticComplex!;
  const state = await dances.get(), stop = vi.spyOn(avatar, 'stopAction');
  let read = () => {};
  const slow = () => vi.spyOn(dances, 'get').mockImplementationOnce(() => new Promise((resolve) => (read = () => resolve(state))));
  await click('全部 4', 'tab');
  slow();
  await more('乙', '收藏');
  await press('乙');
  await press('丙');
  await act(async () => read());
  expect(play).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledWith(expect.objectContaining({ start: 'mmd_c' }));
  slow();
  await more('丁', '收藏');
  await press('丁');
  await click('停止跳舞');
  await act(async () => read());
  expect(stop).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledOnce();
  expect((await dances.get()).favorites).toContain('mmd_d');
  await press('丁');
  expect(play).toHaveBeenCalledTimes(2);
});

it('goes while another motion plays: its keys would act on that one', async () => {
  const bar = () => screen.queryByRole('region', { name: '舞蹈播放条', hidden: true });
  await plays(false, { id: 'wave', durationS: 4 });
  expect(bar()).toBeNull();
  await plays(false);
  await plays(false, { id: 'mmd_b' });
  expect(bar(), 'the next dance of the list').not.toBeNull();
});

it('asks for the keyboard at the search field alone; Escape clears it, then closes the lists', async () => {
  const { takeKey } = await lists();
  await act(async () => void fireEvent.pointerDown(dance('乙')));
  expect(takeKey).not.toHaveBeenCalled();
  const field = screen.getByRole('textbox', { name: '搜索舞蹈' });
  await act(async () => void fireEvent.pointerDown(field));
  expect(takeKey).toHaveBeenCalledOnce();
  await act(async () => void fireEvent.change(field, { target: { value: '乙' } }));
  await act(async () => void fireEvent.keyDown(field, { key: 'Escape' }));
  expect(rows()).toEqual(['甲', '乙']);
  await act(async () => void fireEvent.keyDown(field, { key: 'Escape' }));
  expect(screen.queryByRole('list')).toBeNull();
});

it('hides the lyrics while the lists stand in their place', async () => {
  await push({ lyrics: LYRICS });
  await plays(false, { tS: 4.2 });
  await lists(LIBRARY, { lyrics: LYRICS });
  const words = document.querySelector('[data-lyrics]')!;
  expect(words.closest('[data-behind]')).not.toBeNull();
  await click('收起列表');
  expect([words.isConnected, words.closest('[data-behind]')]).toEqual([true, null]);
});

it('counts the seconds until she begins, and then no more', async () => {
  vi.useFakeTimers();
  await push({ startsAt: Date.now() + 2000 });
  const count = () => screen.queryByRole('timer')?.textContent;
  expect(count()).toBe('2');
  await act(async () => void vi.advanceTimersByTime(1000));
  expect(count()).toBe('1');
  await act(async () => void vi.advanceTimersByTime(1000));
  expect(count()).toBeUndefined();
});

it('shows as a dance begins that was counted in for longer than it shows', async () => {
  await run(3100);
  await push({ id: 'mmd_b', startsAt: Date.now() + 5000 });
  await run(5000);
  await push({ id: 'mmd_b' });
  await plays(false, { id: 'mmd_b', tS: 0 });
  expect(on()).toBe(true);
  await run(3100);
  expect(on()).toBe(false);
});

it('counts on when a second of the count ends a moment early', async () => {
  vi.useFakeTimers();
  const begins = Date.now() + 2000;
  await push({ startsAt: begins });
  vi.spyOn(Date, 'now').mockReturnValue(begins - 1001);
  await act(async () => void vi.advanceTimersByTime(1000));
  expect(screen.queryByRole('timer')?.textContent).toBe('1');
});
