import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Btn, SearchField, Slider, Switch, Tabs } from '../../src/ui';
import { Select } from '../../src/ui/Select';
import { Table, TableCell, TableHead, TableRow } from '../../src/ui/Table';

afterEach(cleanup);

describe('Btn', () => {
  it('clicks, and ignores clicks while disabled or loading', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Btn onClick={onClick}>保存</Btn>);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Btn onClick={onClick} disabled disabledReason="还有 1 个任务没完成">
        保存
      </Btn>,
    );
    const b = screen.getByRole('button', { name: '保存' });
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.getAttribute('title')).toBe('还有 1 个任务没完成');
    expect(document.getElementById(b.getAttribute('aria-describedby') ?? '')?.textContent).toBe('还有 1 个任务没完成');
    fireEvent.click(b);

    rerender(
      <Btn onClick={onClick} loading>
        保存
      </Btn>,
    );
    expect(screen.getByRole('button', { name: '保存' }).getAttribute('aria-busy')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('mouse-only buttons block ⏎ and space and say why', () => {
    render(
      <Btn variant="danger" mouseOnly>
        批准
      </Btn>,
    );
    const b = screen.getByRole('button', { name: '批准' });
    expect(fireEvent.keyDown(b, { key: 'Enter' })).toBe(false);
    expect(fireEvent.keyUp(b, { key: ' ' })).toBe(false);
    expect(screen.getByRole('status').textContent).toBe('仅限鼠标点击');
    expect(fireEvent.keyDown(b, { key: 'a' })).toBe(true);
  });
});

describe('SearchField', () => {
  it('submits the text on Enter, but not while an input method is composing', () => {
    const onSubmit = vi.fn();
    render(<SearchField value="周报" label="搜索记忆" onSubmit={onSubmit} />);
    const box = screen.getByRole('textbox', { name: '搜索记忆' });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('周报');
  });

  it('does not steal focus on its shortcut while a modal overlay is open', () => {
    render(
      <>
        <SearchField value="" label="搜索记忆" shortcut="⌘F" />
        <div role="dialog" aria-modal="true" />
      </>,
    );
    const box = screen.getByRole('textbox', { name: '搜索记忆' });
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(document.activeElement).not.toBe(box);
  });
});

describe('Tabs', () => {
  const tabs = [
    { id: 'p', label: '待处理', count: 3 },
    { id: 'a', label: '全部任务' },
    { id: 'g', label: '目标' },
  ];

  it('writes 读不到 in place of a count that could not be read, never 0', () => {
    render(<Tabs tabs={[{ id: 'r', label: '角色任务', count: 'error' }, ...tabs]} value="r" />);
    const tab = screen.getByRole('tab', { name: /角色任务/ });
    expect(tab.textContent).toBe('角色任务读取失败');
    expect(tab.querySelector('[data-error]')?.textContent).toBe('读取失败');
  });

  it('leaves Q/E alone while typing', () => {
    const onChange = vi.fn();
    render(
      <>
        <input aria-label="搜索" />
        <Tabs tabs={tabs} value="p" onChange={onChange} />
      </>,
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: '搜索' }), { key: 'q' });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Slider', () => {
  it('lets the readout be typed and clamps to the range', () => {
    const onChange = vi.fn();
    render(<Slider label="大小" value={100} min={50} max={200} unit="%" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /大小：100%/ }));
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '500' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(200);
  });
});

describe('disabled while open', () => {
  it('a Select list closes when the Select is disabled, and an option picked from it changes nothing', () => {
    const onChange = vi.fn();
    const options = [
      { value: '8', label: '08:00' },
      { value: '9', label: '09:00' },
    ];
    const { rerender } = render(<Select label="简报时间" value="8" options={options} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '简报时间' }));
    const option = screen.getByRole('option', { name: '09:00' });
    rerender(<Select label="简报时间" value="8" options={options} onChange={onChange} disabled />);
    fireEvent.click(option);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('a Slider drops what was typed when it is disabled, and Enter changes nothing', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Slider label="光圈" value={2} min={1} max={16} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /光圈：2/ }));
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '8' } });
    rerender(<Slider label="光圈" value={2} min={1} max={16} onChange={onChange} disabled />);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });
});

describe('Switch, Table, FilterChips and KV', () => {
  describe('Switch', () => {
    it('does nothing while disabled and gives the reason as its description', () => {
      const onChange = vi.fn();
      render(<Switch checked={false} label="附上截图" disabled disabledReason="屏幕录制未允许" onChange={onChange} />);
      const sw = screen.getByRole('switch', { name: '附上截图' });
      fireEvent.click(sw);
      fireEvent.keyDown(sw, { key: ' ' });
      expect(onChange).not.toHaveBeenCalled();
      expect(sw.getAttribute('aria-disabled')).toBe('true');
      expect(document.getElementById(sw.getAttribute('aria-describedby') ?? '')?.textContent).toBe('屏幕录制未允许');
    });
  });

  describe('Table', () => {
    const rows = ['a', 'b', 'c'];
    const table = (props: { selected?: string | null; onSelect?: (id: string) => void; onOpen?: (id: string) => void }) => (
      <Table
        label="运行记录"
        head={
          <TableHead menu>
            <TableCell head>任务</TableCell>
            <TableCell head num>
              轮次
            </TableCell>
          </TableHead>
        }
        {...props}
      >
        {rows.map((id, i) => (
          <TableRow key={id} id={id} menu={<button type="button">⋯</button>}>
            <TableCell>任务 {id}</TableCell>
            <TableCell num>{i + 1}</TableCell>
          </TableRow>
        ))}
      </Table>
    );

    it('leaves ↵ on the row-end ⋯ to the button', () => {
      const onOpen = vi.fn();
      render(table({ onOpen }));
      const menu = screen.getAllByRole('button', { name: '⋯' })[0] as HTMLElement;
      fireEvent.keyDown(menu, { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
    });
  });
});
