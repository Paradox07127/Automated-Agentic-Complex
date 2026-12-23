import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Btn, Menu, NumberField, RadioDot, Select, Slider, Switch, Toast } from '../../src/ui';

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

it('a dangerous approval cannot be pressed with ⏎ or space', () => {
  render(<Btn variant="danger" mouseOnly>批准</Btn>);
  const b = screen.getByRole('button', { name: '批准' });
  expect(fireEvent.keyDown(b, { key: 'Enter' })).toBe(false);
  expect(fireEvent.keyDown(b, { key: ' ' })).toBe(false);
  expect(fireEvent.keyUp(b, { key: ' ' })).toBe(false);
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
