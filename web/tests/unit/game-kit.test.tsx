import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CommFloat, GameSeg, GameTabs, GameWheel, LoadBar, MailNote, OptionStack, PkgRow, RowMenu, Stepper, type GameWheelItem, type GameWheelProps, type WheelPress } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.removeAttribute('data-reduce-motion');
});

it('GameTabs moves with ←→ Home End', () => {
  const onChange = vi.fn();
  const tabs = [
    { id: 'look', label: '外观', icon: 'look' as const },
    { id: 'show', label: '显示', icon: 'eye' as const },
    { id: 'mod', label: '模组设置', icon: 'tune' as const },
  ];
  render(<GameTabs label="外观页签" tabs={tabs} value="show" onChange={onChange} />);
  for (const key of ['ArrowRight', 'ArrowLeft', 'End', 'Home']) fireEvent.keyDown(screen.getByRole('tab', { name: '显示' }), { key });
  expect(onChange.mock.calls.flat()).toEqual(['mod', 'look', 'mod', 'look']);
});

it('GameSeg with two options flips on a click anywhere, and a locked one takes no key', () => {
  const onChange = vi.fn();
  const seg = (disabled: boolean) => <GameSeg label="思考" options={[{ value: 'on', label: '开' }, { value: 'off', label: '关' }]} value="on" disabled={disabled} onChange={onChange} />;
  const { rerender } = render(seg(true));
  fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowRight' });
  expect(onChange).not.toHaveBeenCalled();
  rerender(seg(false));
  fireEvent.click(screen.getByRole('radio', { name: '开' }));
  expect(onChange).toHaveBeenLastCalledWith('off');
});

it('Stepper steps, by 10 with Shift, from a typed number too, and keeps the value in range', () => {
  const onChange = vi.fn();
  render(<Stepper label="权重" value={5} min={1} max={100000} onChange={onChange} />);
  const box = screen.getByRole('spinbutton', { name: '权重' });
  fireEvent.click(screen.getByRole('button', { name: '权重：增加' }));
  fireEvent.click(screen.getByRole('button', { name: '权重：减少' }), { shiftKey: true });
  fireEvent.change(box, { target: { value: '200000' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  fireEvent.change(box, { target: { value: '50' } });
  fireEvent.keyDown(box, { key: 'ArrowUp' });
  fireEvent.change(box, { target: { value: '' } });
  fireEvent.blur(box);
  expect(onChange.mock.calls.flat()).toEqual([6, 1, 100000, 51]);
});

it('a list of values closes when its setting is locked while it is open', () => {
  const list = (disabled: boolean) => <Stepper label="音色" options={['1', '2', '3', '4', '5', '6', '7'].map((v) => ({ value: v, label: v }))} value="1" disabled={disabled} onChange={() => {}} />;
  const { rerender } = render(list(false));
  fireEvent.click(screen.getByRole('button', { name: /^音色/, expanded: false }));
  expect(screen.getByRole('listbox')).toBeTruthy();
  rerender(list(true));
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('RowMenu: a row that is off does nothing', () => {
  const onSelect = vi.fn();
  render(<RowMenu label="更多" items={[{ label: '删除', disabled: true, onSelect }]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
  expect(onSelect).not.toHaveBeenCalled();
});

it('MailNote: Esc that cancels an input-method candidate keeps the edited sentence', () => {
  const onText = vi.fn();
  render(<MailNote title="t" kind="k" time="1" lead="l" quote={{ title: 'q', body: 'b' }} text="改过的句子ni" original="原句" textLabel="句子" onText={onText} />);
  const box = screen.getByRole('textbox', { name: '句子' });
  fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
  fireEvent.keyDown(box, { key: 'Escape', keyCode: 229 });
  expect(onText).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(onText).toHaveBeenCalledWith('原句');
});

it.each([false, true])('LoadBar at 100 %% reports the end once, so the bar goes away (reduced motion: %s)', (calm) => {
  vi.useFakeTimers();
  document.documentElement.toggleAttribute('data-reduce-motion', calm);
  const onDone = vi.fn();
  render(<LoadBar fraction={1} onDone={onDone} />);
  act(() => vi.advanceTimersByTime(calm ? 0 : 2000));
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('CommFloat: the close key, half outside the window, is a clickable region of its own', () => {
  render(
    <CommFloat name="示例乙" close={<button type="button">关闭</button>}>
      消息
    </CommFloat>,
  );
  expect(screen.getByRole('button', { name: '关闭' }).closest('[data-region]')).not.toBeNull();
});

const ITEMS: GameWheelItem[] = ['对话页', '待处理', '免打扰', '点穿', '放回原位', '自由活动', '送礼物', '角色页'].map((label, i) => ({ id: `s${i}`, label, icon: 'file' }));

/** The wheel, drawn again for each press the shell forwards. */
function wheel(props: Partial<GameWheelProps> = {}) {
  const onRun = vi.fn();
  const onClose = vi.fn();
  const at = (items: (GameWheelItem | null)[], press?: WheelPress, more: Partial<GameWheelProps> = props) => <GameWheel items={items} center={{ en: 'AC', name: '示例乙', desc: '待命' }} label="快捷轮盘" onRun={onRun} onClose={onClose} press={press} {...more} />;
  const { rerender } = render(at(ITEMS));
  return { onRun, onClose, send: (press: WheelPress, items: (GameWheelItem | null)[] = ITEMS, more?: Partial<GameWheelProps>) => rerender(at(items, press, more)) };
}

it('GameWheel: a held press released in the centre, on an empty slot, or on a slot that changed under it runs nothing', () => {
  const centre = wheel();
  centre.send({ phase: 'move', x: 0, y: -80 });
  centre.send({ phase: 'up', x: 3, y: 2, ms: 180 });
  expect(centre.onClose).toHaveBeenCalledTimes(1);
  expect(centre.onRun).not.toHaveBeenCalled();
  cleanup();
  const empty = wheel();
  empty.send({ phase: 'up', x: 70, y: 70, ms: 400 }, ITEMS.map((it, i) => (i === 3 ? null : it)));
  expect(empty.onClose).toHaveBeenCalledTimes(1);
  expect(empty.onRun).not.toHaveBeenCalled();
  cleanup();
  const turned = wheel();
  turned.send({ phase: 'move', x: 0, y: -80 });
  turned.send({ phase: 'up', x: 0, y: -80, ms: 400 }, [{ ...ITEMS[0]!, label: '结束对话' }, ...ITEMS.slice(1)]);
  expect(turned.onRun).not.toHaveBeenCalled();
});

/** On slot 2, right of the centre. */
const ON_2: WheelPress = { phase: 'move', x: 178, y: 0 };
const UP_2: WheelPress = { ...ON_2, phase: 'up', ms: 900 };
const DEEP = ITEMS.map((it, i) => (i === 2 ? { ...it, deeper: true } : it));

it('GameWheel: one press runs one command, on its release', () => {
  const { onRun, send } = wheel();
  send(ON_2);
  expect(onRun).not.toHaveBeenCalled();
  send(UP_2);
  send({ ...UP_2, x: 0, y: 178 });
  expect(onRun.mock.calls).toEqual([['s2', 2]]);
});

it('GameWheel: resting on a slot opens its level once; that slot, or a level that came by itself, runs nothing on release', () => {
  vi.useFakeTimers();
  const opened = wheel({ level: 'a' });
  opened.send(ON_2, DEEP);
  act(() => vi.advanceTimersByTime(300));
  expect(opened.onRun).toHaveBeenCalledTimes(1);
  opened.send(ON_2, ITEMS, { level: 'b' });
  opened.send(UP_2, ITEMS, { level: 'b' });
  expect(opened.onRun).toHaveBeenCalledTimes(1);
  cleanup();
  const replaced = wheel({ level: 'a' });
  replaced.send(ON_2);
  replaced.send(ON_2, ITEMS, { level: 'b' });
  replaced.send(UP_2, ITEMS, { level: 'b' });
  expect(replaced.onRun).not.toHaveBeenCalled();
});

it('GameWheel: resting opens nothing on a slot that is off or that changed meanwhile', () => {
  vi.useFakeTimers();
  const { onRun, send } = wheel();
  send(ON_2, DEEP.map((it) => ({ ...it, off: '已关闭', offRuns: true })));
  act(() => vi.advanceTimersByTime(300));
  cleanup();
  const turned = wheel();
  turned.send(ON_2, DEEP);
  turned.send(ON_2, DEEP.map((it) => ({ ...it, label: `${it.label}二` })));
  act(() => vi.advanceTimersByTime(300));
  expect([...onRun.mock.calls, ...turned.onRun.mock.calls]).toEqual([]);
});

it('GameWheel: opened at the screen’s edge, a press let go where it began runs nothing', () => {
  const { onRun, send } = wheel({ origin: { x: 10, y: 10 } });
  send({ phase: 'up', x: -216, y: -216, ms: 100 });
  expect(onRun).not.toHaveBeenCalled();
});

it('GameWheel: a held key runs its command once', () => {
  const { onRun } = wheel();
  const menu = screen.getByRole('menu', { name: '快捷轮盘' });
  for (const repeat of [false, true, true]) fireEvent.keyDown(menu, { key: '3', repeat });
  fireEvent.keyDown(menu, { key: 'ArrowRight' });
  for (const repeat of [false, true, true]) fireEvent.keyDown(menu, { key: 'Enter', repeat });
  expect(onRun.mock.calls).toEqual([['s2', 2], ['s0', 0]]);
});

it('GameWheel: a click on a slot runs it, and one past the wheel only closes it', () => {
  const { onRun, onClose } = wheel();
  fireEvent.pointerDown(window, { button: 0, clientX: 300, clientY: -10 });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onRun).not.toHaveBeenCalled();
  fireEvent.pointerDown(window, { button: 0, clientX: 178, clientY: 0 });
  expect(onRun).toHaveBeenCalledWith('s2', 2);
});

it('a press on 说话 that is cancelled or lost is no release, and a right press begins nothing', () => {
  const onPressStart = vi.fn(), onPressEnd = vi.fn();
  render(<OptionStack items={[{ id: 'talk', label: '说话', icon: 'mic' }]} onPick={() => {}} onPressStart={onPressStart} onPressEnd={onPressEnd} />);
  const row = screen.getByRole('button', { name: '说话' });
  fireEvent.pointerDown(row, { button: 2, pointerId: 1 });
  expect(onPressStart).not.toHaveBeenCalled();
  for (const end of [fireEvent.pointerUp, fireEvent.pointerCancel, fireEvent.lostPointerCapture]) {
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    end(row, { pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
  }
  expect(onPressEnd.mock.calls).toEqual([['talk', 'up'], ['talk', 'cancel'], ['talk', 'cancel']]);
});

it('a package that cannot be switched to now takes no click', () => {
  const onClick = vi.fn();
  render(<ul><PkgRow name="佩丽卡" version="1.0.3" size="411 MB" open={{ onClick, disabled: true }} /></ul>);
  fireEvent.click(screen.getByRole('button', { name: /佩丽卡/ }));
  expect(onClick).not.toHaveBeenCalled();
});
