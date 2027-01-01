import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DancesChange, DancesState } from '../../../protocol/ui-bridge/dances.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MmdEntry } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { useDances } from '../../src/features/character/useDances';
import { Shelf, type ShelfHandle, type ShelfProps } from '../../src/pages/mmd/Shelf';
import { dropBefore } from '../../src/pages/mmd/shelfRows';
import { ToastHost } from '../../src/shell/toast';
import { isDisabled, whyOff } from './dom';

const dance = (id: string, title: string, more: Partial<MmdEntry> = {}): MmdEntry => ({
  id, title, durationS: 100, bgm: null, vocal: null, stage: null, lyrics: null, hasCamera: false, useCamera: true, ikOff: false, footIk: 'file', trim: null, faceWeight: 1, marks: [], importedAt: 0, hasFace: false, project: null, role: null, failed: {}, ...more,
});
// 丙 cannot be played by the character on the page.
const LIBRARY = [
  dance('a', '甲', { importedAt: 1, durationS: 300, hasCamera: true }),
  dance('b', '乙', { importedAt: 4, durationS: 100 }),
  dance('c', '丙', { importedAt: 3, durationS: 200, failed: { her: 'bad_bones' } }),
  dance('d', '丁', { importedAt: 2, durationS: 400 }),
];

let bridge: AgenticComplexBridge;
const calls = { onPreview: vi.fn(), onPlay: vi.fn(), onOption: vi.fn(), onRename: vi.fn(), onMedia: vi.fn(), onRemove: vi.fn() };

function Host(props: Partial<ShelfProps>) {
  const dances = useDances(true);
  return (
    <>
      <Shelf entries={LIBRARY} unread={false} current="her" dances={dances} shown={undefined} playing={false} desk={false} playOff={null} editOff={null} importKey={null} importFirst={null} status={null} offsets={() => null} {...calls} {...props} />
      <ToastHost />
    </>
  );
}

const save = (change: DancesChange) => bridge.dances.change(change);
const state = (): Promise<DancesState> => bridge.dances.get();
const items = async (list: string) => (await state()).lists.find((l) => l.id === list)?.items;
const row = (title: string) => screen.getByRole('option', { name: title });
const shown = () => screen.queryAllByRole('option').map((o) => o.getAttribute('aria-label'));
const key = (k: string, more = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key: k, ...more });
const tab = (name: RegExp) => screen.getByRole('tab', { name });

async function mount(props: Partial<ShelfProps> = {}) {
  await save({ op: 'create', id: 'work', name: '工作', ids: ['a', 'b', 'gone', 'c', 'd'] });
  await save({ op: 'create', id: 'girls', name: '女团', ids: ['d'] });
  const client = createQueryClient(), page = (more: Partial<ShelfProps>) => <QueryClientProvider client={client}><Host {...props} {...more} /></QueryClientProvider>;
  const { rerender } = render(page({}));
  await screen.findByRole('tab', { name: /工作/ });
  return (more: Partial<ShelfProps>) => rerender(page(more));
}
const openList = async () => {
  fireEvent.click(tab(/工作/));
  await waitFor(() => expect(shown()).toEqual(['甲', '乙', '丙', '丁']));
};

/** Presses on a row, moves over what `under` finds at `y` and lets go there. */
function drag(from: Element, under: Element, y = 0, end: () => void = () => fireEvent.pointerUp(window)) {
  document.elementFromPoint = () => under;
  fireEvent.pointerDown(from, { button: 0, buttons: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(window, { buttons: 1, clientX: 20, clientY: y });
  end();
}

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  Reflect.deleteProperty(document, 'elementFromPoint');
});

it('plays from the row in the order shown, without the dances she cannot play', async () => {
  await mount();
  expect(shown()).toEqual(['乙', '丙', '丁', '甲']);
  fireEvent.doubleClick(row('丁'));
  expect(calls.onPlay).toHaveBeenLastCalledWith({ ids: ['b', 'd', 'a'], from: 'all', start: 'd' });
  fireEvent.doubleClick(row('丙'));
  expect(calls.onPlay).toHaveBeenCalledTimes(1);

  await openList();
  fireEvent.click(row('乙'));
  expect(calls.onPreview).toHaveBeenLastCalledWith('b');
  key('Enter');
  expect(calls.onPlay).toHaveBeenLastCalledWith({ ids: ['a', 'b', 'd'], from: 'work', start: 'b' });

  await act(async () => void (await save({ op: 'add', to: 'queue', ids: ['d', 'a'] })));
  fireEvent.click(screen.getByRole('button', { name: '播放队列' }));
  await waitFor(() => expect(shown()).toEqual(['丁', '甲']));
  fireEvent.click(within(row('甲')).getByRole('button', { name: '在桌面播放' }));
  expect(calls.onPlay).toHaveBeenLastCalledWith({ start: 'a' });
});

it('gives the player the order shown in 全部, unless the dance has its place in the queue', async () => {
  const ref = createRef<ShelfHandle>();
  await mount({ ref, shown: 'd' });
  expect(ref.current!.playOf()).toEqual({ ids: ['b', 'd', 'a'], from: 'all', start: 'd' });
  await act(async () => void (await save({ op: 'add', to: 'queue', ids: ['d', 'a'] })));
  await waitFor(() => expect(ref.current!.playOf()).toEqual({ start: 'd' }));
});

it('an arrow at the end of the list does not start its dance over', async () => {
  await mount({ shown: 'd' });
  fireEvent.click(row('丁'));
  row('丁').focus();
  key('ArrowDown');
  await waitFor(() => expect(calls.onPreview).toHaveBeenLastCalledWith('a'));
  calls.onPreview.mockClear();
  key('ArrowDown');
  expect(calls.onPreview).not.toHaveBeenCalled();
});

it('only selects while the desktop plays', async () => {
  await mount({ desk: true });
  fireEvent.click(row('乙'));
  expect(row('乙').getAttribute('aria-selected')).toBe('true');
  expect(calls.onPreview).not.toHaveBeenCalled();
});

it('puts the picked dances in a list and takes that back from the notice and by the key', async () => {
  await mount();
  fireEvent.click(row('乙'));
  fireEvent.click(row('丁'), { shiftKey: true });
  fireEvent.click(row('甲'), { metaKey: true });
  expect(screen.getByText('已选 4 支')).toBeTruthy();
  const toGirls = async () => {
    fireEvent.click(screen.getByRole('button', { name: '加入列表' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '女团' }));
    await waitFor(async () => expect(await items('girls')).toEqual(['d', 'b', 'c', 'a']));
  };
  await toGirls();
  await screen.findByText('3 支已加入「女团」');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(async () => expect(await items('girls')).toEqual(['d']));
  await toGirls();
  key('z', { metaKey: true });
  await waitFor(async () => expect(await items('girls')).toEqual(['d']));
});

it('the lists to put a dance in close once the dance leaves the library', async () => {
  const again = await mount();
  fireEvent.contextMenu(row('乙'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '加入列表' }));
  await screen.findByRole('menuitem', { name: '新建列表' });
  again({ entries: LIBRARY.filter((e) => e.id !== 'b') });
  await waitFor(() => expect(screen.queryByRole('menuitem', { name: '新建列表' })).toBeNull());
});

it('下一支播放 leaves out the dance that is counted in', async () => {
  const change = vi.spyOn(bridge.dances, 'change');
  vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => (void state().then((s) => cb({ ...s, coming: 'b' })), () => {}));
  await mount();
  fireEvent.click(row('乙'));
  fireEvent.click(row('甲'), { metaKey: true });
  fireEvent.contextMenu(row('甲'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^下一支播放/ }));
  await waitFor(() => expect(change).toHaveBeenLastCalledWith({ op: 'next', ids: ['a'] }));
});

it('drags a dance to another place in its list, onto a list, onto ＋ and gives up on Esc', async () => {
  await mount();
  await openList();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 40));
  drag(row('甲'), row('丙'), 30);
  // The dance no longer in the library keeps its place.
  await waitFor(async () => expect(await items('work')).toEqual(['b', 'gone', 'c', 'a', 'd']));
  await waitFor(() => expect(shown()).toEqual(['乙', '丙', '甲', '丁']));

  drag(row('丁'), row('乙'), 5, () => {
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.pointerUp(window);
  });
  drag(row('乙'), tab(/女团/));
  await waitFor(async () => expect(await items('girls')).toEqual(['d', 'b']));
  expect(await items('work')).toEqual(['b', 'gone', 'c', 'a', 'd']);

  drag(row('丙'), screen.getByRole('button', { name: '新建列表' }));
  const field = await screen.findByRole('textbox', { name: '列表名称' });
  fireEvent.change(field, { target: { value: '睡前' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(async () => expect((await state()).lists.at(-1)).toMatchObject({ name: '睡前', items: ['c'] }));
});

it('moves nothing while the list is sorted or searched', async () => {
  await mount();
  await openList();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '乙' } });
  await waitFor(() => expect(shown()).toEqual(['乙']));
  const change = vi.spyOn(bridge.dances, 'change');
  drag(row('乙'), row('乙'), 30);
  row('乙').focus();
  key('ArrowDown', { altKey: true });
  expect(change).not.toHaveBeenCalled();
});

it('finds where dropped dances go', () => {
  const order = ['a', 'b', 'c', 'd'];
  expect(dropBefore(order, ['a'], 'c', false)).toBe('c');
  expect(dropBefore(order, ['a'], 'd', true)).toBeNull();
  expect(dropBefore(order, ['a', 'c'], 'b', true)).toBe('d');
  expect(dropBefore(order, ['b'], 'a', true)).toBeUndefined();
  expect(dropBefore(order, ['b'], 'b', false)).toBeUndefined();
});

it('Delete takes a dance out of a list, and asks to delete it from the library in 全部', async () => {
  await mount();
  fireEvent.click(row('丁'));
  key('Delete');
  expect(calls.onRemove).toHaveBeenCalledWith([LIBRARY[3]]);
  expect(await items('work')).toHaveLength(5);

  await openList();
  fireEvent.click(row('乙'));
  key('Delete');
  await waitFor(() => expect(shown()).toEqual(['甲', '丙', '丁']));
  expect(await items('work')).toEqual(['a', 'gone', 'c', 'd']);
  expect(row('丙').getAttribute('aria-selected')).toBe('true');
  expect(calls.onRemove).toHaveBeenCalledTimes(1);
});

it('sorts and filters 全部 and a list each in its own way', async () => {
  await mount();
  await act(async () => void (await bridge.dances.play({ ids: ['d'], from: 'all' })));
  const choose = async (key: string, to: string) => {
    fireEvent.click(screen.getByRole('button', { name: '排序和筛选' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: to }));
    expect(screen.getByRole('button', { name: '排序和筛选' }).textContent).toBe(key);
  };
  await choose('时长', '时长');
  expect(shown()).toEqual(['乙', '丙', '甲', '丁']);
  await choose('最近跳的', '最近跳的');
  expect(shown()[0]).toBe('丁');
  await openList();
  await choose('有镜头', '有镜头');
  expect(shown()).toEqual(['甲']);
});

it('turns the camera of a dance on and off, and says that a dance has none', async () => {
  await mount();
  const own = within(row('甲')).getByRole('button', { name: '用舞蹈自带的镜头' }), none = within(row('乙')).getByRole('button', { name: '用舞蹈自带的镜头' });
  fireEvent.click(own);
  expect(calls.onOption).toHaveBeenCalledWith('a', { useCamera: false });
  fireEvent.click(none);
  expect(calls.onOption).toHaveBeenCalledTimes(1);
  expect([isDisabled(own), isDisabled(none), whyOff(none)]).toEqual([false, true, '这支舞没有自带镜头']);
  fireEvent.contextMenu(row('乙'));
  expect(isDisabled(await screen.findByRole('menuitem', { name: /用舞蹈自带的镜头/ }))).toBe(true);
});

it('leaves its keys to a field being typed in', async () => {
  await mount();
  key('ArrowDown');
  const starred = () => within(row('乙')).getByRole('button', { name: '收藏' }).getAttribute('aria-pressed');
  const first = starred();
  const field = screen.getByRole('textbox', { name: '搜索舞蹈' });
  field.focus();
  key('f');
  key('Delete');
  field.blur();
  await act(async () => {});
  expect([starred(), calls.onRemove.mock.calls]).toEqual([first, []]);
  key('f');
  await waitFor(async () => expect((await state()).favorites).toHaveLength(1));
});

it('says why a change was not saved', async () => {
  await mount();
  vi.spyOn(bridge.dances, 'change').mockRejectedValue(Object.assign(new Error(), { code: 'failed', detail: '磁盘已满' }));
  fireEvent.click(within(row('乙')).getByRole('button', { name: '收藏' }));
  await screen.findByText('保存失败：磁盘已满');
});

it('finds the dance shown: in the list open, else in the whole library with the search cleared', async () => {
  const ref = { current: null as ShelfHandle | null };
  await mount({ ref, shown: 'a' });
  await openList();
  act(() => ref.current!.find());
  expect(tab(/工作/).getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(row('甲'));
  expect(ref.current!.playOf()).toEqual({ ids: ['a', 'b', 'd'], from: 'work', start: 'a' });
  fireEvent.click(tab(/女团/));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '丁' } });
  act(() => ref.current!.find());
  expect(tab(/全部/).getAttribute('aria-selected')).toBe('true');
  expect(shown()).toHaveLength(4);
  expect(document.activeElement).toBe(row('甲'));
});

it('takes back its own change alone: what was changed after it, here or in another window, stays', async () => {
  await mount();
  fireEvent.click(within(row('甲')).getByRole('button', { name: '收藏' }));
  await screen.findByText('「甲」已加入「收藏」');
  await act(async () => {
    await save({ op: 'add', to: 'favorites', ids: ['b'] });
    await save({ op: 'create', id: 'new', name: '新的', ids: [] });
  });
  key('z', { metaKey: true });
  await waitFor(async () => expect((await state()).favorites).toEqual(['b']));
  expect((await state()).lists.map((l) => l.id)).toEqual(['work', 'girls', 'new']);
  // Taken out, a dance comes back to its place among those that are there now.
  await openList();
  fireEvent.click(row('乙'));
  key('Delete');
  await waitFor(async () => expect(await items('work')).toEqual(['a', 'gone', 'c', 'd']));
  await act(async () => void (await save({ op: 'remove', from: 'work', ids: ['gone'] })));
  key('z', { metaKey: true });
  await waitFor(async () => expect(await items('work')).toEqual(['a', 'b', 'c', 'd']));
});

it('of two changes made at once each has its own way back', async () => {
  await mount();
  fireEvent.click(within(row('甲')).getByRole('button', { name: '收藏' }));
  fireEvent.click(within(row('乙')).getByRole('button', { name: '收藏' }));
  await waitFor(async () => expect((await state()).favorites).toEqual(['a', 'b']));
  await screen.findByText('「乙」已加入「收藏」');
  key('z', { metaKey: true });
  await waitFor(async () => expect((await state()).favorites).toEqual(['a']));
});

it('from the search field ↓ goes to a dance found, which Enter plays', async () => {
  await mount({ shown: 'a' });
  const field = screen.getByRole('textbox', { name: '搜索舞蹈' });
  field.focus();
  fireEvent.change(field, { target: { value: '乙' } });
  key('ArrowDown');
  expect(document.activeElement).toBe(row('乙'));
  key('Enter');
  expect(calls.onPlay).toHaveBeenCalledWith({ ids: ['b'], from: 'all', start: 'b' });
});

it('Delete takes nothing out once the selection was cleared and no row has the focus', async () => {
  await mount();
  await openList();
  fireEvent.click(row('乙'));
  fireEvent.click(row('丙'), { shiftKey: true });
  fireEvent.click(screen.getByRole('button', { name: '取消选择' }));
  (document.activeElement as HTMLElement | null)?.blur();
  key('Delete');
  await act(async () => {});
  expect(await items('work')).toHaveLength(5);
});

it('undo keeps what another window saved while the change was on its way, and a new list that was filled since', async () => {
  const { result } = renderHook(() => useDances(true));
  await save({ op: 'create', id: 'work', name: '工作', ids: ['a', 'b'] });
  const change = bridge.dances.change;
  vi.spyOn(bridge.dances, 'change').mockImplementationOnce(async (c) => (await change({ op: 'add', to: 'favorites', ids: ['d'] }), change(c)));
  let back = (await result.current.change({ op: 'add', to: 'favorites', ids: ['a'] }))!;
  await act(async () => void (await back()));
  expect((await state()).favorites).toEqual(['d']);

  back = (await result.current.change({ op: 'create', id: 'new', name: '新的', ids: [] }))!;
  await save({ op: 'add', to: 'new', ids: ['c'] });
  await act(async () => void (await back()));
  expect(await items('new')).toEqual(['c']);
});

it('undo keeps what another window saves just before it or just before the change', async () => {
  const { result } = renderHook(() => useDances(true));
  await save({ op: 'add', to: 'queue', ids: ['a', 'b'] });
  const change = bridge.dances.change, spy = vi.spyOn(bridge.dances, 'change');
  const after = (other: DancesChange) => spy.mockImplementationOnce(async (c) => (await change(other), change(c)));
  let back = (await result.current.change({ op: 'create', id: 'mine', name: '我的', ids: [] }))!;
  after({ op: 'create', id: 'other', name: '另一个', ids: ['c'] });
  await act(async () => void (await back()));
  expect((await state()).lists).toEqual([{ id: 'other', name: '另一个', items: ['c'] }]);

  after({ op: 'add', to: 'queue', ids: ['d'] });
  back = (await result.current.change({ op: 'next', ids: ['c'] }))!;
  await act(async () => void (await back()));
  expect((await state()).queue).toEqual(['a', 'b', 'd']);
});

it('undo leaves a queue that was replaced since as it is', async () => {
  const { result } = renderHook(() => useDances(true));
  await bridge.dances.play({ ids: ['a', 'b', 'c'], from: 'all' });
  const back = (await result.current.change({ op: 'remove', from: 'queue', ids: ['b'] }))!;
  await bridge.dances.play({ ids: ['d', 'a'], from: 'favorites' });
  await act(async () => void (await back()));
  expect((await state()).queue).toEqual(['d', 'a']);
});

it('undo takes back a move after another dance was added', async () => {
  const { result } = renderHook(() => useDances(true));
  await save({ op: 'create', id: 'work', name: '工作', ids: ['a', 'b', 'c'] });
  const back = (await result.current.change({ op: 'move', in: 'work', ids: ['c'], before: 'a' }))!;
  await save({ op: 'add', to: 'work', ids: ['d'] });
  await act(async () => void (await back()));
  expect(await items('work')).toEqual(['a', 'b', 'd', 'c']);
});

it('the error of a failed read goes with the next state', async () => {
  vi.spyOn(bridge.dances, 'get').mockRejectedValueOnce(new Error('down'));
  const { result } = renderHook(() => useDances(true));
  await waitFor(() => expect(result.current.error).not.toBeNull());
  await act(async () => void (await save({ op: 'add', to: 'favorites', ids: ['a'] })));
  expect(result.current.state?.favorites).toEqual(['a']);
  expect(result.current.error).toBeNull();
});
