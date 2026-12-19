import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Btn, Field, IconBtn, RadioDot, RadioDotGroup, Row, SearchField, Slider, SRow, Switch, Tabs } from '../../src/ui';
import i18n from '../../src/i18n';
import { Select } from '../../src/ui/Select';
import { FilterChips } from '../../src/ui/FilterChips';
import { KV } from '../../src/ui/KV';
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

  it('shows tip as its title while enabled', () => {
    render(<Btn variant="link" tip="打开这个会话">去终端</Btn>);
    expect(screen.getByRole('button', { name: '去终端' }).getAttribute('title')).toBe('打开这个会话');
  });
});

describe('IconBtn', () => {
  it('has a label, a tooltip and a pressed state', () => {
    render(<IconBtn icon="pin" label="固定" pressed />);
    const b = screen.getByRole('button', { name: '固定' });
    expect(b.getAttribute('title')).toBe('固定');
    expect(b.getAttribute('aria-pressed')).toBe('true');
  });

  it('stays focusable when disabled with a reason, says why on hover and focus, and ignores clicks', () => {
    const onClick = vi.fn();
    render(<IconBtn icon="refresh" label="重新检测" disabled disabledReason="后台没有运行" onClick={onClick} />);
    const b = screen.getByRole('button', { name: '重新检测' }) as HTMLButtonElement;
    expect(b.hasAttribute('disabled')).toBe(false);
    expect(b.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(b);
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('后台没有运行');
    expect(b.getAttribute('aria-describedby')).toBe(tip.id);
    fireEvent.mouseLeave(b);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(b);
    expect(screen.getByRole('tooltip').textContent).toBe('后台没有运行');
    fireEvent.blur(b);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('moves the reason with the button when the page scrolls while it shows', () => {
    let btnRect = { top: 80, bottom: 100, left: 40 };
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const r = this.getAttribute('role') === 'tooltip' ? { top: 0, bottom: 40, left: 0 } : btnRect;
      return { ...r, right: r.left + 20, x: r.left, y: r.top, width: 20, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
    });
    try {
      render(<IconBtn icon="refresh" label="重新检测" disabled disabledReason="后台没有运行" />);
      fireEvent.mouseEnter(screen.getByRole('button', { name: '重新检测' }));
      const tip = screen.getByRole('tooltip');
      expect(tip.style.top).toBe('104px');
      btnRect = { top: 300, bottom: 320, left: 40 };
      fireEvent.scroll(window);
      expect(tip.style.top).toBe('324px');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Field', () => {
  it('says why it is disabled under the box and links the reason', () => {
    render(<Field label="令牌" value="" disabled disabledReason="后台没有运行" />);
    const box = screen.getByRole('textbox', { name: '令牌' }) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    const why = screen.getByText('后台没有运行');
    expect(box.getAttribute('aria-describedby')).toBe(why.id);
  });

  it('marks an invalid value and links its error text', () => {
    render(<Field label="端口" value="abc" invalid error="端口要是数字" />);
    const box = screen.getByRole('textbox', { name: '端口' });
    expect(box.getAttribute('aria-invalid')).toBe('true');
    const err = screen.getByText('端口要是数字');
    expect(box.getAttribute('aria-describedby')).toBe(err.id);
    expect(box.getAttribute('aria-errormessage')).toBe(err.id);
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

  it('focuses the box on its shortcut, and only on that chord', () => {
    render(<SearchField value="" label="搜索记忆" shortcut="⌘F" />);
    const box = screen.getByRole('textbox', { name: '搜索记忆' });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(document.activeElement).not.toBe(box);
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(document.activeElement).toBe(box);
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

describe('RadioDot', () => {
  it('selects on click and on space, and says it is checked', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<RadioDot checked={false} label="任务完成：出声" onSelect={onSelect} />);
    const dot = screen.getByRole('radio', { name: '任务完成：出声' });
    expect(dot.getAttribute('aria-checked')).toBe('false');
    expect(dot.tabIndex).toBe(0);
    fireEvent.click(dot);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(fireEvent.keyDown(dot, { key: ' ' })).toBe(false);
    expect(onSelect).toHaveBeenCalledTimes(2);
    rerender(<RadioDot checked label="任务完成：出声" onSelect={onSelect} />);
    expect(dot.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(dot);
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('ignores clicks and space while disabled; without onSelect it leaves the tab order to the row', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<RadioDot checked={false} label="提醒：不提示" disabled onSelect={onSelect} />);
    const dot = screen.getByRole('radio', { name: '提醒：不提示' });
    fireEvent.click(dot);
    fireEvent.keyDown(dot, { key: ' ' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(dot.getAttribute('aria-disabled')).toBe('true');
    rerender(<RadioDot checked label="Codex" size="sm" />);
    const sm = screen.getByRole('radio', { name: 'Codex' });
    expect(sm.getAttribute('data-size')).toBe('sm');
    expect(sm.tabIndex).toBe(-1);
  });
});

describe('RadioDotGroup', () => {
  const LEVELS = ['出声', '只出卡', '不提示'];
  function Levels({ start = 1, disabled = false }: { start?: number | null; disabled?: boolean }) {
    const [at, setAt] = useState<number | null>(start);
    return (
      <RadioDotGroup label="完成">
        {LEVELS.map((l, i) => (
          <RadioDot key={l} label={`完成：${l}`} checked={at === i} tabStop={at === null ? i === 0 : at === i} disabled={disabled} onSelect={() => setAt(i)} />
        ))}
      </RadioDotGroup>
    );
  }
  const dots = () => screen.getAllByRole('radio');

  it('is one named group with one Tab stop, the checked dot', () => {
    render(<Levels />);
    expect(screen.getByRole('radiogroup', { name: '完成' })).toBeTruthy();
    expect(dots().map((d) => d.tabIndex)).toEqual([-1, 0, -1]);
    cleanup();
    render(<Levels start={null} />);
    expect(dots().map((d) => d.tabIndex)).toEqual([0, -1, -1]);
  });

  it('moves the selection and the focus with the arrow keys, wrapping at the ends', () => {
    render(<Levels />);
    act(() => dots()[1]!.focus());
    fireEvent.keyDown(dots()[1]!, { key: 'ArrowRight' });
    expect(dots().map((d) => d.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(document.activeElement).toBe(dots()[2]);
    expect(dots().map((d) => d.tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.keyDown(dots()[2]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dots()[0]);
    expect(dots()[0]!.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(dots()[0]!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(dots()[2]);
    fireEvent.keyDown(dots()[2]!, { key: 'ArrowUp' });
    expect(dots()[1]!.getAttribute('aria-checked')).toBe('true');
  });

  it('changes nothing with the arrows while disabled', () => {
    render(<Levels disabled />);
    fireEvent.keyDown(dots()[1]!, { key: 'ArrowRight' });
    expect(dots().map((d) => d.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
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

  it('wraps Q / E at the ends by default and stops there with loop={false}', () => {
    const abc = [
      { id: 'a', label: '甲' },
      { id: 'b', label: '乙' },
      { id: 'c', label: '丙' },
    ];
    const onChange = vi.fn();
    const { rerender } = render(<Tabs tabs={abc} value="a" onChange={onChange} />);
    fireEvent.keyDown(window, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('b');
    fireEvent.keyDown(window, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('c');
    onChange.mockClear();
    rerender(<Tabs tabs={abc} value="a" loop={false} onChange={onChange} />);
    fireEvent.keyDown(window, { key: 'q' });
    expect(onChange).not.toHaveBeenCalled();
    rerender(<Tabs tabs={abc} value="c" loop={false} onChange={onChange} />);
    fireEvent.keyDown(window, { key: 'e' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('b');
  });

  it('moves selection and focus with arrows, Home and End; only the selected tab is in the Tab order', () => {
    const onChange = vi.fn();
    function Host() {
      const [v, setV] = useState('p');
      return (
        <Tabs
          tabs={tabs}
          value={v}
          keys={false}
          onChange={(id) => {
            onChange(id);
            setV(id);
          }}
        />
      );
    }
    render(<Host />);
    const list = screen.getByRole('tablist');
    const [p, a, g] = screen.getAllByRole('tab');
    expect([p, a, g].map((t) => t?.tabIndex)).toEqual([0, -1, -1]);
    p?.focus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('a');
    expect(document.activeElement).toBe(a);
    expect(a?.getAttribute('aria-selected')).toBe('true');
    expect([p, a, g].map((t) => t?.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement).toBe(g);
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(p);
    fireEvent.keyDown(list, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('p');
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('g');
  });

  it('writes the count as [n] and draws no keycaps when keys is off', () => {
    const { container } = render(<Tabs tabs={tabs} value="p" keys={false} />);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('待处理[3]');
    expect(container.querySelector('kbd')).toBeNull();
  });

  it('draws no Q / E caps, and Q / E still switch tabs', () => {
    const onChange = vi.fn();
    const { container } = render(<Tabs tabs={tabs} value="p" onChange={onChange} />);
    expect(container.querySelector('kbd')).toBeNull();
    expect(screen.getByRole('tablist').firstElementChild?.getAttribute('role')).toBe('tab');
    fireEvent.keyDown(window, { key: 'e' });
    expect(onChange).toHaveBeenLastCalledWith('a');
    fireEvent.keyDown(window, { key: 'q' });
    expect(onChange).toHaveBeenLastCalledWith('g');
  });
});

describe('Row', () => {
  it('activates with ⏎ and space, not while disabled', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Row title="整理周报" onClick={onClick} />);
    const row = screen.getByRole('button');
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: ' ' });
    expect(onClick).toHaveBeenCalledTimes(2);
    rerender(<Row title="整理周报" onClick={onClick} disabled disabledReason="已归档" />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('true');
  });

  it('reads a selected row as pressed', () => {
    render(<Row title="修 HostLink" selected />);
    expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true');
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

  it('keeps a typed value between steps instead of rounding it', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Slider label="大小" value={100} min={50} max={200} step={5} unit="%" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /大小：100%/ }));
    const box = screen.getByRole('spinbutton');
    fireEvent.change(box, { target: { value: '137' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(137);
    rerender(<Slider label="大小" value={137} min={50} max={200} step={5} unit="%" onChange={onChange} />);
    expect(screen.getByRole('slider', { name: '大小' }).getAttribute('aria-valuenow')).toBe('137');
  });

  it('moves one step on an arrow and ten steps on Shift+arrow, clamped to the range', () => {
    const onChange = vi.fn();
    render(<Slider label="大小" value={100} min={50} max={200} step={5} onChange={onChange} />);
    const s = screen.getByRole('slider', { name: '大小' });
    fireEvent.keyDown(s, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith(105);
    fireEvent.keyDown(s, { key: 'ArrowRight', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(150);
    fireEvent.keyDown(s, { key: 'ArrowLeft', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(50);
  });

  it('opens the readout box with a digit typed on the slider', () => {
    render(<Slider label="大小" value={100} min={50} max={200} step={5} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: '大小' }), { key: '1' });
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('1');
  });

  it('names the typing box with its range in the interface language', async () => {
    await act(() => i18n.changeLanguage('en'));
    try {
      render(<Slider label="Size" value={100} min={50} max={200} />);
      fireEvent.click(screen.getByRole('button', { name: /Size: 100/ }));
      expect(screen.getByRole('spinbutton', { name: 'Size (50–200)' })).not.toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('does not open the readout editor while disabled', () => {
    render(<Slider label="大小" value={100} min={50} max={200} disabled />);
    fireEvent.click(screen.getByRole('button', { name: /大小/ }));
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect((screen.getByRole('slider') as HTMLInputElement).disabled).toBe(true);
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

describe('SRow', () => {
  it('names the row, shows the effect tag, and the disabled reason on hover as on the settings page', () => {
    render(<SRow id="wintext" title="窗口文字" desc="关闭会删除已收集内容" effect="backend" pending disabled disabledReason="屏幕录制未允许" control={<Switch checked label="窗口文字" />} />);
    const row = screen.getByRole('group', { name: '窗口文字' });
    expect(row.id).toBe('set-wintext');
    expect(row.textContent).toContain('重启后生效');
    expect(row.title).toBe('屏幕录制未允许');
    expect(row.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('Switch, Table, FilterChips and KV', () => {
  describe('Switch', () => {
    it('is a role=switch that reports aria-checked and flips once on Space, Enter and click', () => {
      const onChange = vi.fn();
      const { rerender } = render(<Switch checked={false} label="窗口文字" onChange={onChange} />);
      const sw = screen.getByRole('switch', { name: '窗口文字' });
      expect(sw.getAttribute('aria-checked')).toBe('false');
      fireEvent.keyDown(sw, { key: ' ' });
      expect(onChange).toHaveBeenLastCalledWith(true);
      rerender(<Switch checked label="窗口文字" onChange={onChange} />);
      expect(sw.getAttribute('aria-checked')).toBe('true');
      fireEvent.keyDown(sw, { key: 'Enter' });
      expect(onChange).toHaveBeenLastCalledWith(false);
      fireEvent.click(sw);
      expect(onChange).toHaveBeenCalledTimes(3);
    });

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
    const rowEls = () => screen.getAllByRole('row').slice(1);

    it('moves the selection with ↑↓, stops at the ends and opens the row on ↵', () => {
      const onSelect = vi.fn();
      const onOpen = vi.fn();
      render(table({ onSelect, onOpen }));
      const [a, b, c] = rowEls();
      expect(a?.tabIndex).toBe(0);
      expect(b?.tabIndex).toBe(-1);
      a?.focus();
      fireEvent.keyDown(a as HTMLElement, { key: 'ArrowDown' });
      expect(onSelect).toHaveBeenLastCalledWith('b');
      expect(document.activeElement).toBe(b);
      fireEvent.keyDown(b as HTMLElement, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(c);
      fireEvent.keyDown(c as HTMLElement, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(c);
      fireEvent.keyDown(c as HTMLElement, { key: 'ArrowUp' });
      expect(onSelect).toHaveBeenLastCalledWith('b');
      fireEvent.keyDown(b as HTMLElement, { key: 'Enter' });
      expect(onOpen).toHaveBeenCalledWith('b');
    });

    it('marks the selected row and makes it the Tab stop; uncontrolled clicks select too', () => {
      render(table({ selected: 'c' }));
      const [a, , c] = rowEls();
      expect(c?.getAttribute('aria-selected')).toBe('true');
      expect(c?.tabIndex).toBe(0);
      expect(a?.tabIndex).toBe(-1);
      fireEvent.click(a?.querySelector('td') as HTMLElement);
      expect(a?.getAttribute('aria-selected')).toBe('true');
      expect(c?.getAttribute('aria-selected')).toBe('false');
    });

    it('selected on a row it does not have, its first row is the Tab stop', () => {
      render(table({ selected: 'missing' }));
      const [a, b, c] = rowEls();
      expect([a?.tabIndex, b?.tabIndex, c?.tabIndex]).toEqual([0, -1, -1]);
    });

    it('leaves ↵ on the row-end ⋯ to the button', () => {
      const onOpen = vi.fn();
      render(table({ onOpen }));
      const menu = screen.getAllByRole('button', { name: '⋯' })[0] as HTMLElement;
      fireEvent.keyDown(menu, { key: 'Enter' });
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('has a column header per column plus the ⋯ column, and right-aligned number cells', () => {
      render(table({}));
      expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['任务', '轮次', '']);
      const num = screen.getByRole('columnheader', { name: '轮次' });
      expect(num.dataset.num).toBeDefined();
      expect(screen.getByRole('grid', { name: '运行记录' })).toBeTruthy();
    });
  });

  describe('FilterChips', () => {
    const options = [
      { value: 'all', label: '全部', count: 50 },
      { value: 'waiting', label: '等你', count: 5 },
      { value: 'failed', label: '失败', count: 2 },
    ];

    it('single: picks one, shows counts and walks with ←→', () => {
      const onChange = vi.fn();
      render(<FilterChips label="按状态筛选" options={options} value={['all']} onChange={onChange} />);
      const chips = screen.getAllByRole('button');
      expect(chips.map((c) => c.textContent)).toEqual(['全部50', '等你5', '失败2']);
      expect(chips[0]?.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(chips[1] as HTMLElement);
      expect(onChange).toHaveBeenLastCalledWith(['waiting']);
      chips[0]?.focus();
      fireEvent.keyDown(chips[0] as HTMLElement, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(chips[1]);
      fireEvent.keyDown(chips[1] as HTMLElement, { key: 'ArrowLeft' });
      fireEvent.keyDown(chips[0] as HTMLElement, { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(chips[2]);
    });

    it('single: reports every press to onPick, the lit chip too, which onChange does not hear', () => {
      const onChange = vi.fn();
      const onPick = vi.fn();
      render(<FilterChips label="按状态筛选" options={options} value={['all']} onChange={onChange} onPick={onPick} />);
      const [all, waiting] = screen.getAllByRole('button');
      fireEvent.click(all as HTMLElement);
      expect(onPick).toHaveBeenLastCalledWith('all');
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.click(waiting as HTMLElement);
      expect(onPick).toHaveBeenLastCalledWith('waiting');
      expect(onPick).toHaveBeenCalledTimes(2);
    });

    it('multiple: toggles each chip on and off independently', () => {
      render(<FilterChips label="按来源筛选" multiple options={options} value={['failed']} />);
      const [all, waiting, failed] = screen.getAllByRole('button');
      fireEvent.click(all as HTMLElement);
      expect(all?.getAttribute('aria-pressed')).toBe('true');
      expect(failed?.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(failed as HTMLElement);
      expect(failed?.getAttribute('aria-pressed')).toBe('false');
      expect(waiting?.getAttribute('aria-pressed')).toBe('false');
    });
  });

  describe('KV', () => {
    it('lists keys and values, marks mono values and shows — for missing data', () => {
      render(
        <KV
          items={[
            { key: '状态', value: '进行中' },
            { key: '工作目录', value: '~/Documents', mono: true },
            { key: '退出码', value: null },
          ]}
        />,
      );
      const values = Array.from(document.querySelectorAll('dd'));
      expect(Array.from(document.querySelectorAll('dt')).map((d) => d.textContent)).toEqual(['状态', '工作目录', '退出码']);
      expect(values.slice(0, 2).map((d) => d.textContent)).toEqual(['进行中', '~/Documents']);
      expect(values[1]?.dataset.mono).toBeDefined();
      expect(values[2]?.querySelector('[data-stub="Missing"]')?.getAttribute('data-why')).toBe('unsupported');
      expect(values[2]?.hasAttribute('title')).toBe(false);
    });

    it('shows — for an undefined value too', () => {
      render(<KV items={[{ key: '退出码', value: undefined }]} />);
      expect(document.querySelector('dd [data-stub="Missing"]')?.textContent).toMatch(/^—/);
    });
  });
});
