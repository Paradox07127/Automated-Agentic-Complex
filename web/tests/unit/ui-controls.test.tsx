import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast, ToastHost } from '../../src/shell/toast';
import { formatTokens, parseTokens } from '../../src/domain';
import { Btn, Menu, NumberField, RadioDot, RadioDotGroup, Row, Select, Slider, Switch, Toast } from '../../src/ui';

afterEach(cleanup);

it('a disabled or busy control does nothing when clicked', () => {
  const act = vi.fn();
  render(
    <>
      <Btn disabled disabledReason="还有 1 个任务没完成" onClick={act}>保存</Btn>
      <Btn loading onClick={act}>检测</Btn>
      <Switch checked={false} label="附上截图" disabled onChange={act} />
      <Menu label="管理" items={[{ kind: 'item', label: '归档', disabled: true, reason: '先停止任务', onSelect: act }]} />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  for (const el of [screen.getByRole('button', { name: '保存' }), screen.getByRole('button', { name: '检测' }), screen.getByRole('switch'), screen.getByRole('menuitem')]) fireEvent.click(el);
  fireEvent.keyDown(screen.getByRole('switch'), { key: ' ' });
  expect(act).not.toHaveBeenCalled();
});

it('an option marked unusable and a locked choice cannot be picked', () => {
  const pick = vi.fn();
  render(
    <>
      <Select label="基础角色" value="a" options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙', off: '没有这个包' }]} onChange={pick} />
      <RadioDot checked={false} label="只在菜单栏" disabled onSelect={pick} />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: /基础角色/ }));
  fireEvent.click(screen.getByRole('option', { name: /乙/ }));
  fireEvent.click(screen.getByRole('radio'));
  expect(pick).not.toHaveBeenCalled();
});

it.each(['Enter', ' '])('holding %j on a switch or a row acts once', (key) => {
  const act = vi.fn();
  render(
    <>
      <Switch checked={false} label="附上截图" onChange={act} />
      <Row title="整理周报" onClick={act} />
    </>,
  );
  for (const el of [screen.getByRole('switch'), screen.getByRole('button', { name: /整理周报/ })]) {
    act.mockClear();
    fireEvent.keyDown(el, { key });
    fireEvent.keyDown(el, { key, repeat: true });
    expect(act).toHaveBeenCalledTimes(1);
  }
});

it('an arrow key in a choice steps over one that cannot be picked', () => {
  const pick = vi.fn();
  render(
    <RadioDotGroup label="播放方式">
      <RadioDot checked label="单次" onSelect={pick} />
      <RadioDot checked={false} label="循环" disabled onSelect={pick} />
      <RadioDot checked={false} label="随机" onSelect={() => pick('随机')} />
    </RadioDotGroup>,
  );
  fireEvent.keyDown(screen.getByRole('radio', { name: '单次' }), { key: 'ArrowRight' });
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: '随机' }));
  expect(pick).toHaveBeenCalledExactlyOnceWith('随机');
});

it('an emptied number keeps the saved one', () => {
  const change = vi.fn();
  const { container } = render(<><NumberField label="每日上限" value={5} onChange={change} /><Slider label="音量" value={50} min={0} max={100} onChange={change} /></>);
  fireEvent.click(screen.getByRole('button', { name: /音量/ }));
  for (const box of container.querySelectorAll('input:not([type="range"])')) {
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);
  }
  expect(change).not.toHaveBeenCalled();
});

it.each([
  { severity: 'danger', message: '没保存' },
  { severity: 'warning', message: '没保存\nconfig_unreadable' },
] as const)('a $severity notice of a failure stays until its close key is pressed', (notice) => {
  vi.useFakeTimers();
  try {
    render(<Toast {...notice} />);
    act(() => void vi.advanceTimersByTime(10_000));
    expect(screen.getByText(/没保存/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(screen.queryByText(/没保存/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('a press on the key of an open menu closes it and does not open it again; Esc closes only the menu', () => {
  const outer = vi.fn();
  document.addEventListener('keydown', outer);
  render(<Menu look="dots" label="管理" items={[{ kind: 'item', label: '归档' }]} />);
  const key = screen.getByRole('button', { name: '管理' });
  const press = () => (fireEvent.pointerDown(key), fireEvent.mouseDown(key), fireEvent.click(key));
  press();
  expect(screen.getByRole('menu')).toBeTruthy();
  press();
  expect(screen.queryByRole('menu')).toBeNull();
  press();
  fireEvent.keyDown(key, { key: 'Escape' });
  document.removeEventListener('keydown', outer);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(key);
  expect(outer).not.toHaveBeenCalled();
});

it('an action runs once, however often it is pressed while the toast leaves', () => {
  const onClick = vi.fn();
  render(<Toast message="已暂停" action={{ label: '继续', onClick }} />);
  const button = screen.getByRole('button', { name: '继续' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('later notices, and the same failure again, push no unread failure out, and still show', () => {
  render(<ToastHost />);
  const shown = () => screen.queryAllByText(/./, { selector: '[data-g="text"]' }).map((x) => x.textContent);
  act(() => ['没保存', '没发出', '没发出'].forEach((m) => toast(m, { severity: 'danger' })));
  act(() => ['已复制', '已刷新'].forEach((m) => toast(m)));
  expect(shown()).toEqual(['没保存', '没发出', '已刷新']);
  act(() => toast('没删除', { severity: 'danger' }));
  act(() => toast('已复制'));
  expect(shown()).toEqual(['没保存', '没发出', '没删除', '已复制']);
});

it('a number box takes back what it shows, and a count written with K or M', () => {
  const change = vi.fn();
  render(<NumberField label="上下文长度" value={131_072} min={4096} max={2_000_000} step={4096} int snap freeInput format={formatTokens} parse={parseTokens} onChange={change} />);
  const box = screen.getByRole('spinbutton') as HTMLInputElement;
  const enter = (value: string) => {
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value } });
    fireEvent.blur(box);
  };
  const shown = box.value;
  enter(shown);
  enter('128 Q');
  expect(change).not.toHaveBeenCalled();
  enter('128K');
  enter('1.5m');
  enter('200000');
  expect(change.mock.calls).toEqual([[128_000], [1_500_000], [200_000]]);
});

it("a slider's reading opens with its number selected, and a digit typed on the slider stays in front of the next", () => {
  render(<Slider label="音量" value={100} min={0} max={200} unit="%" />);
  const box = () => screen.getByRole<HTMLInputElement>('spinbutton');
  const selected = () => box().value.slice(box().selectionStart!, box().selectionEnd!);
  fireEvent.click(screen.getByRole('button'));
  expect(selected()).toBe('100');
  fireEvent.keyDown(box(), { key: 'Escape' });
  fireEvent.keyDown(screen.getByRole('slider'), { key: '1' });
  expect([box().value, selected()]).toEqual(['1', '']);
});

it('increasing an empty nullable number field lands on its minimum instead of skipping past it', () => {
  const change = vi.fn();
  render(<NumberField label="几支后停止" int nullable min={1} max={99} value={null} onChange={change} />);
  fireEvent.click(screen.getByRole('button', { name: /增加/ }));
  fireEvent.keyDown(screen.getByRole('spinbutton'), { key: 'ArrowUp' });
  expect(change.mock.calls).toEqual([[1], [1]]);
});
