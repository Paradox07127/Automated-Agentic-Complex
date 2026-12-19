import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Banner, ContextMenu, Dialog, CountBadge, Fraction, Menu, Select, StatusTag, Toast, type MenuItem } from '../../src/ui';
import { IconBtn } from '../../src/ui/IconBtn';
import { InfoTip } from '../../src/ui/InfoTip';
import { NumberField } from '../../src/ui/NumberField';
import { SearchField } from '../../src/ui/SearchField';
import { Sheet } from '../../src/ui/Sheet';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('SearchField', () => {
  it('its shortcut selects the whole query, so typing replaces it', () => {
    render(<SearchField value="截图" label="搜索设置" shortcut="⌘F" />);
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: '搜索设置' });
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 2]);
  });
});

describe('Select', () => {
  const options = [
    { value: 'q', label: '安静' },
    { value: 'm', label: '适中' },
    { value: 'a', label: '活跃', risky: true },
  ];

  it('opens from the keyboard, moves the active option and picks with ⏎', () => {
    const onChange = vi.fn();
    render(<Select label="主动程度" value="m" options={options} onChange={onChange} />);
    const trigger = screen.getByRole('button', { name: '主动程度' });
    expect(trigger.textContent).toBe('适中');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const list = screen.getByRole('listbox');
    expect(document.activeElement).toBe(list);
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(list.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: /活跃/ }).id);
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('a');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on esc without choosing, and stays shut while disabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Select label="主动程度" value="m" options={options} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '主动程度' }));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    rerender(<Select label="主动程度" value="m" options={options} onChange={onChange} disabled />);
    fireEvent.click(screen.getByRole('button', { name: '主动程度' }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('marks risky options for screen readers too', () => {
    render(<Select label="主动程度" value="m" options={options} open />);
    expect(screen.getByRole('option', { name: /活跃.*有风险/ })).toBeTruthy();
  });

  it('renders the list on body, outside the row, so a later row cannot paint over it', () => {
    const onChange = vi.fn();
    render(
      <div data-testid="row" data-theme="light" style={{ isolation: 'isolate', overflow: 'hidden' }}>
        <Select label="休息提醒" value="m" options={options} onChange={onChange} />
      </div>,
    );
    const trigger = screen.getByRole('button', { name: '休息提醒' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const list = screen.getByRole('listbox', { name: '休息提醒' });
    expect(list.parentElement).toBe(document.body);
    expect(screen.getByTestId('row').contains(list)).toBe(false);
    expect(list.getAttribute('data-theme')).toBe('light');
    expect(trigger.getAttribute('aria-controls')).toBe(list.id);
    expect(document.activeElement).toBe(list);
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(list.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: '安静' }).id);
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('picks with the mouse inside the list and closes on a click outside', () => {
    const onChange = vi.fn();
    render(<Select label="主动程度" value="m" options={options} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '主动程度' }));
    const quiet = screen.getByRole('option', { name: '安静' });
    fireEvent.mouseDown(quiet);
    fireEvent.click(quiet);
    expect(onChange).toHaveBeenCalledWith('q');
    fireEvent.click(screen.getByRole('button', { name: '主动程度' }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens upward inside the window when there is no room below the caption', () => {
    const tall = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(100);
    try {
      render(<Select label="主动程度" value="m" options={options} />);
      const drop = document.querySelector('[data-stub="Select"]') as HTMLElement;
      const vh = window.innerHeight;
      drop.getBoundingClientRect = () => ({ top: vh - 40, bottom: vh - 8, left: 100, right: 340, width: 240, height: 32, x: 100, y: vh - 40, toJSON: () => ({}) });
      fireEvent.click(screen.getByRole('button', { name: '主动程度' }));
      const list = screen.getByRole('listbox');
      expect(list.style.top).toBe('');
      expect(vh - parseFloat(list.style.bottom)).toBeLessThanOrEqual(vh - 40);
      expect(parseFloat(list.style.maxHeight)).toBeLessThanOrEqual(vh - 40 - 8);
      expect(list.style.left).toBe('96px');
      expect(list.style.width).toBe('248px');
      expect(drop.hasAttribute('data-up')).toBe(true);
    } finally {
      tall.mockRestore();
    }
  });
});

describe('Menu', () => {
  const del = vi.fn();
  const archive = vi.fn();
  const items: MenuItem[] = [
    { kind: 'item', label: '重命名' },
    { kind: 'item', label: '归档', disabled: true, reason: '先停止任务', onSelect: archive },
    { kind: 'sep' },
    { kind: 'item', label: '删除…', danger: true, onSelect: del },
  ];

  it('opens with ↓, walks the items with arrows (skipping separators) and runs the focused one', () => {
    render(<Menu label="管理" items={items} />);
    const trigger = screen.getByRole('button', { name: /管理/ });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: '管理' });
    expect(document.activeElement?.textContent).toBe('重命名');
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('删除…');
    fireEvent.click(document.activeElement as HTMLElement);
    expect(del).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('gives an item a line of what it is for, marks the current one, and shows an off entry\'s reason in that line', () => {
    render(
      <Menu
        label="页面"
        open
        items={[
          { kind: 'item', label: '对话', icon: 'send', desc: '和她聊天' },
          { kind: 'item', label: '任务', icon: 'clock', desc: '交给她办的事', current: true },
          { kind: 'item', label: '每日简报', icon: 'sun', desc: '这一天发生了什么', off: '已关闭：请在「功能」开启「每日简报」' },
          { kind: 'item', label: '重命名' },
        ]}
      />,
    );
    const menu = screen.getByRole('menu');
    expect(menu.hasAttribute('data-desc')).toBe(true);
    const [chat, tasks, brief, plain] = screen.getAllByRole('menuitem');
    expect(chat!.querySelector('[data-desc]')?.textContent).toBe('和她聊天');
    expect(chat!.hasAttribute('aria-current')).toBe(false);
    expect(tasks!.getAttribute('aria-current')).toBe('true');
    expect(brief!.querySelector('[data-desc]')?.textContent).toBe('已关闭：请在「功能」开启「每日简报」');
    expect(brief!.hasAttribute('data-off')).toBe(true);
    expect(brief!.querySelector('[data-off]')).toBeNull();
    expect(plain!.querySelector('[data-desc]')).toBeNull();
  });

  it('draws the bar trigger\'s icon before its label', () => {
    render(<Menu label="任务" look="bar" labelIcon="clock" items={items} />);
    const trigger = screen.getByRole('button', { name: '任务' });
    expect([...trigger.querySelectorAll('svg')].map((s) => s.getAttribute('data-icon'))).toEqual(['clock', 'chevd']);
  });

  it('does not run disabled items and shows why', () => {
    render(<Menu label="管理" items={items} open />);
    const item = screen.getByRole('menuitem', { name: /归档/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('先停止任务');
    fireEvent.click(item);
    expect(archive).not.toHaveBeenCalled();
  });

  it('esc closes and returns focus to the trigger', () => {
    render(<Menu label="管理" items={items} />);
    const trigger = screen.getByRole('button', { name: /管理/ });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('esc closes a click-opened menu wherever the focus is', () => {
    render(<Menu label="管理" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: /管理/ }));
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('esc closes an open menu inside a dialog without closing the dialog', () => {
    const onCancel = vi.fn();
    render(
      <Dialog open title="设置" onClose={onCancel}>
        <Menu label="管理" items={items} />
      </Dialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: /管理/ }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('esc on the trigger closes a menu opened by click', () => {
    render(<Menu label="管理" items={items} />);
    const trigger = screen.getByRole('button', { name: /管理/ });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('renders the popup outside the trigger\'s ancestors so their overflow cannot clip it', () => {
    const { container } = render(
      <div data-testid="clip" style={{ overflow: 'hidden', isolation: 'isolate' }}>
        <Menu label="管理" items={items} />
      </div>,
    );
    const trigger = screen.getByRole('button', { name: /管理/ });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: '管理' });
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(screen.getByTestId('clip').contains(menu)).toBe(false);
    expect(document.activeElement?.textContent).toBe('重命名');
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('carries the trigger\'s theme onto the popup', () => {
    render(
      <nav data-theme="dark">
        <Menu label="管理" items={items} open />
      </nav>,
    );
    expect(screen.getByRole('menu').getAttribute('data-theme')).toBe('dark');
  });

  it('closes on a click outside, but not on a click inside the popup', () => {
    render(<Menu label="管理" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: /管理/ }));
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: /归档/ }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('caps a long menu below the viewport and scrolls the focused item into view', () => {
    const many: MenuItem[] = Array.from({ length: 24 }, (_, h) => ({ kind: 'item', label: `${String(h).padStart(2, '0')}:00` }));
    render(<Menu label="开始" items={many} />);
    const trigger = screen.getByRole('button', { name: /开始/ });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    const cap = parseFloat(menu.style.maxHeight);
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThanOrEqual(320);
    expect(cap).toBeLessThanOrEqual(window.innerHeight - 16);
    // jsdom does no layout: give the popup a 100 px window onto 24 rows of 32 px.
    Object.defineProperty(menu, 'clientHeight', { configurable: true, value: 100 });
    screen.getAllByRole('menuitem').forEach((el, i) => {
      Object.defineProperty(el, 'offsetTop', { configurable: true, value: 4 + i * 32 });
      Object.defineProperty(el, 'offsetHeight', { configurable: true, value: 32 });
    });
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('23:00');
    expect(menu.scrollTop).toBe(4 + 24 * 32 - 100);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(menu.scrollTop).toBe(4);
  });

  it('closes after a radio pick and stays open after a checkbox toggle', () => {
    const pick = vi.fn();
    const sort: MenuItem[] = [
      { kind: 'item', label: '按时间', radio: true, checked: true, onSelect: pick },
      { kind: 'item', label: '按名称', radio: true, checked: false, onSelect: pick },
      { kind: 'sep' },
      { kind: 'item', label: '显示已归档', checked: false, onSelect: pick },
    ];
    render(<Menu label="排序" items={sort} />);
    const trigger = screen.getByRole('button', { name: /排序/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '显示已归档' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitemradio', { name: '按名称' }));
    expect(pick).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('Toast', () => {
  it('disappears after 2.5 s and its 167 ms exit unless it is persistent', () => {
    vi.useFakeTimers();
    render(<Toast message="已批准 2 张" severity="success" />);
    render(<Toast message="重新交派失败" severity="danger" persistent />);
    expect(screen.getByRole('status').textContent).toContain('已批准 2 张');
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.queryByText('已批准 2 张')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('重新交派失败');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    act(() => {
      vi.advanceTimersByTime(167);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('runs the action once and dismisses after the 167 ms exit', () => {
    vi.useFakeTimers();
    const redo = vi.fn();
    render(<Toast message="已停止" action={{ label: '重新交派', onClick: redo }} />);
    fireEvent.click(screen.getByRole('button', { name: '重新交派' }));
    expect(redo).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(167);
    });
    expect(screen.queryByText('已停止')).toBeNull();
  });
});

describe('status readouts', () => {
  it('StatusTag carries text, or an accessible name when icon-only', () => {
    const { container } = render(<StatusTag state="awaiting_approval" label="◆ 等你批准 · 2 张" />);
    expect(container.textContent).toBe('等你批准 · 2 张');
    expect(container.querySelector('[data-shape="diamond"]')).not.toBeNull();
    render(<StatusTag state="interrupted" iconOnly />);
    expect(screen.getByRole('img', { name: '已中断' }).getAttribute('data-shape')).toBe('hollow-square');
  });

  it('CountBadge hides at zero and Fraction reads out unknown values', () => {
    const { container } = render(<CountBadge count={0} label="等你" />);
    expect(container.innerHTML).toBe('');
    render(<Fraction value={null} total={5} label="步骤" />);
    expect(screen.getByRole('img', { name: '步骤 未知 / 5' }).textContent).toBe('—/5');
  });

  it('danger banners are alerts', () => {
    render(<Banner severity="danger" title="后台服务断开" timer="已断开 00:42" />);
    expect(screen.getByRole('alert').textContent).toContain('已断开 00:42');
  });
});

describe('ContextMenu', () => {
  const items = (run = vi.fn()): MenuItem[] => [
    { kind: 'item', label: '置顶', onSelect: run },
    { kind: 'sep' },
    { kind: 'item', label: '删除…', danger: true },
  ];

  it('opens at the pointer with no trigger button and focuses the first item', () => {
    render(<ContextMenu label="管理「周报」" items={items()} at={{ x: 120, y: 80 }} onClose={() => {}} />);
    const menu = screen.getByRole('menu', { name: '管理「周报」' });
    expect(screen.queryByRole('button', { name: /管理/ })).toBeNull();
    expect(parseFloat(menu.style.left)).toBe(120);
    expect(parseFloat(menu.style.top)).toBe(80);
    expect(document.activeElement?.textContent).toBe('置顶');
  });

  it('asks to close on a press outside, Esc, a resize, a scroll and the window losing focus, not on a press inside', () => {
    const onClose = vi.fn();
    render(<ContextMenu label="管理" items={items()} at={{ x: 10, y: 10 }} onClose={onClose} />);
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: '置顶' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent(window, new Event('resize'));
    fireEvent.scroll(document.body);
    fireEvent(window, new Event('blur'));
    expect(onClose).toHaveBeenCalledTimes(5);
  });

  it('runs the chosen item and closes', () => {
    const run = vi.fn();
    const onClose = vi.fn();
    render(<ContextMenu label="管理" items={items(run)} at={{ x: 10, y: 10 }} onClose={onClose} />);
    fireEvent.click(screen.getByRole('menuitem', { name: '置顶' }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives focus back to the element that opened it on Esc, Tab and a press outside', () => {
    const Host = () => {
      const [at, setAt] = useState<{ x: number; y: number } | null>(null);
      return (
        <>
          <button type="button" onClick={() => setAt({ x: 10, y: 10 })}>行</button>
          <ContextMenu label="管理" items={items()} at={at} onClose={() => setAt(null)} />
        </>
      );
    };
    render(<Host />);
    const row = screen.getByRole('button', { name: '行' });
    for (const close of [() => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }), () => fireEvent.keyDown(document.activeElement!, { key: 'Tab' }), () => fireEvent.pointerDown(document.body)]) {
      row.focus();
      fireEvent.click(row);
      expect(screen.getByRole('menu')).toBeTruthy();
      close();
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(row);
    }
  });

  it('scrolls the focused item into view while the arrow keys move', () => {
    render(<ContextMenu label="管理" items={items()} at={{ x: 10, y: 10 }} onClose={() => {}} />);
    const menu = screen.getByRole('menu');
    Object.defineProperty(menu, 'clientHeight', { value: 100 });
    const last = screen.getByRole('menuitem', { name: '删除…' });
    Object.defineProperty(last, 'offsetTop', { value: 200 });
    Object.defineProperty(last, 'offsetHeight', { value: 30 });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(last);
    expect(menu.scrollTop).toBe(130);
  });

  it('renders nothing while closed', () => {
    render(<ContextMenu label="管理" items={items()} at={null} onClose={() => {}} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Dialog, Sheet and InfoTip overlays', () => {
  afterEach(cleanup);

  it('an irreversible confirm is announced as an alert dialog, a plain one as a dialog', () => {
    render(<Dialog open title="删除记忆？" alarm="删除后无法恢复" onClose={() => {}} />);
    expect(screen.getByRole('alertdialog', { name: '删除记忆？' })).toBeTruthy();
    cleanup();
    render(<Dialog open title="交派任务" onClose={() => {}} />);
    expect(screen.getByRole('dialog', { name: '交派任务' })).toBeTruthy();
  });

  type Overlay = 'dialog' | 'sheet';

  function Harness({ kind, onClose, children }: { kind: Overlay; onClose?: () => void; children?: ReactNode }) {
    const [open, setOpen] = useState(false);
    const close = () => {
      onClose?.();
      setOpen(false);
    };
    const body = children ?? (
      <>
        <input aria-label="名称" />
        <button type="button">选项</button>
      </>
    );
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          打开
        </button>
        {kind === 'dialog' ? (
          <Dialog open={open} title="交派任务" onClose={close} footer={<button type="button">交派</button>}>
            {body}
          </Dialog>
        ) : (
          <Sheet open={open} title="任务详情" onClose={close}>
            {body}
          </Sheet>
        )}
      </>
    );
  }

  function openFrom() {
    const trigger = screen.getByRole('button', { name: '打开' });
    trigger.focus();
    fireEvent.click(trigger);
    return { trigger, dialog: screen.getByRole('dialog') };
  }

  for (const kind of ['dialog', 'sheet'] as const) {
    describe(kind === 'dialog' ? 'Dialog' : 'Sheet', () => {
      it('is a labelled modal dialog and starts on the first body control, not the close button', () => {
        render(<Harness kind={kind} />);
        const { dialog } = openFrom();
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
        expect(document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent).toBe(kind === 'dialog' ? '交派任务' : '任务详情');
        expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '名称' }));
      });

      it('keeps Tab and Shift+Tab inside', () => {
        render(<Harness kind={kind} />);
        const { dialog } = openFrom();
        const inside = Array.from(dialog.querySelectorAll<HTMLElement>('button, input'));
        const last = inside.at(-1);
        const first = inside[0];
        last?.focus();
        fireEvent.keyDown(last as HTMLElement, { key: 'Tab' });
        expect(document.activeElement).toBe(first);
        fireEvent.keyDown(first as HTMLElement, { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(last);
        for (let i = 0; i < inside.length * 2; i++) {
          fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' });
          expect(dialog.contains(document.activeElement)).toBe(true);
        }
      });

      it('respects negative tab indices and keeps disabled reasons reachable', () => {
        render(
          <Harness kind={kind}>
            <button type="button" tabIndex={-2}>只用鼠标</button>
            <NumberField label="分钟" value={30} min={1} max={60} onChange={() => {}} />
            <IconBtn icon="refresh" label="重新读取" disabled disabledReason="后台没有运行" />
          </Harness>,
        );
        const { trigger } = openFrom();
        const input = screen.getByRole('spinbutton', { name: '分钟' });
        const unavailable = screen.getByRole('button', { name: '重新读取' });
        expect(document.activeElement).toBe(input);
        fireEvent.keyDown(input, { key: 'Tab' });
        expect(document.activeElement).toBe(unavailable);
        expect(screen.getByRole('tooltip').textContent).toBe('后台没有运行');
        fireEvent.keyDown(unavailable, { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(input);
        const step = screen.getByRole('button', { name: '增加分钟' });
        step.focus();
        fireEvent.keyDown(step, { key: 'Tab' });
        expect(document.activeElement).toBe(unavailable);
        step.focus();
        fireEvent.keyDown(step, { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(input);
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(document.activeElement).toBe(trigger);
      });

      it('closes on Esc and gives focus back to the trigger', () => {
        const onClose = vi.fn();
        render(<Harness kind={kind} onClose={onClose} />);
        const { trigger } = openFrom();
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(trigger);
      });

      it('closes from the close button and on a scrim press, not on a press inside', () => {
        const onClose = vi.fn();
        render(<Harness kind={kind} onClose={onClose} />);
        const { dialog } = openFrom();
        fireEvent.mouseDown(dialog);
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.mouseDown(dialog.parentElement as HTMLElement);
        expect(onClose).toHaveBeenCalledTimes(1);
        openFrom();
        fireEvent.click(screen.getByRole('button', { name: '关闭' }));
        expect(onClose).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('dialog')).toBeNull();
      });
    });
  }

  describe('Dialog initial focus', () => {
    it('skips an InfoTip and starts on the first field, with the tip closed', () => {
      render(
        <Dialog open title="设置">
          <InfoTip>说明</InfoTip>
          <input aria-label="名称" />
        </Dialog>,
      );
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '名称' }));
      expect(screen.getByRole('tooltip', { hidden: true }).hidden).toBe(true);
    });

    it('falls back to the panel when the body has only an InfoTip', () => {
      render(
        <Dialog open title="设置">
          <InfoTip>说明</InfoTip>
        </Dialog>,
      );
      expect(document.activeElement).toBe(screen.getByRole('dialog'));
    });
  });

  describe('Dialog opened inside a Sheet', () => {
    function Stacked() {
      const [sheet, setSheet] = useState(true);
      const [dialog, setDialog] = useState(false);
      return (
        <Sheet open={sheet} title="任务详情" onClose={() => setSheet(false)}>
          <button type="button" onClick={() => setDialog(true)}>
            停止
          </button>
          <Dialog open={dialog} title="确认停止" onClose={() => setDialog(false)} footer={<button type="button">停止任务</button>}>
            <input aria-label="原因" />
          </Dialog>
        </Sheet>
      );
    }

    const mountRoot = () => {
      const root = document.createElement('div');
      root.id = 'ef-modal-root';
      document.body.appendChild(root);
      return root;
    };

    it('keeps Tab inside the Dialog and Esc closes only the top layer', () => {
      const root = mountRoot();
      try {
        render(<Stacked />);
        fireEvent.click(screen.getByRole('button', { name: '停止' }));
        const dialog = screen.getByRole('dialog', { name: '确认停止' });
        expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '原因' }));
        for (let i = 0; i < 6; i++) {
          fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' });
          expect(dialog.contains(document.activeElement)).toBe(true);
        }
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
        expect(screen.queryByRole('dialog', { name: '确认停止' })).toBeNull();
        expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy();
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
        expect(screen.queryByRole('dialog')).toBeNull();
      } finally {
        cleanup();
        root.remove();
      }
    });
  });

  describe('InfoTip', () => {
    it('shows its text while the ⓘ has focus and describes the ⓘ with it', () => {
      render(<InfoTip>只统计后台记下的轮次。</InfoTip>);
      const btn = screen.getByRole('button', { name: '说明' });
      // Open, the tip moves to <body>; read it by id each time.
      const tip = () => document.getElementById(btn.getAttribute('aria-describedby') ?? '');
      expect(tip()?.getAttribute('role')).toBe('tooltip');
      expect(tip()?.textContent).toBe('只统计后台记下的轮次。');
      expect(tip()?.hidden).toBe(true);
      fireEvent.focus(btn);
      expect(tip()?.hidden).toBe(false);
      expect(tip()?.parentElement).toBe(document.body);
      fireEvent.blur(btn);
      expect(tip()?.hidden).toBe(true);
    });

    it('shows on hover and closes on Esc without closing the dialog around it', () => {
      const onClose = vi.fn();
      render(
        <Dialog open title="设置" onClose={onClose}>
          <InfoTip>说明</InfoTip>
        </Dialog>,
      );
      const btn = screen.getByRole('button', { name: '说明' });
      const tip = () => screen.getByRole('tooltip', { hidden: true });
      fireEvent.mouseEnter(btn.parentElement as HTMLElement);
      expect(tip().hidden).toBe(false);
      fireEvent.mouseLeave(btn.parentElement as HTMLElement);
      expect(tip().hidden).toBe(true);
      fireEvent.focus(btn);
      expect(tip().hidden).toBe(false);
      fireEvent.keyDown(btn, { key: 'Escape' });
      expect(tip().hidden).toBe(true);
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(btn, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on Esc after a hover while focus is elsewhere in the dialog', () => {
      const onClose = vi.fn();
      render(
        <Dialog open title="设置" onClose={onClose}>
          <input aria-label="名称" />
          <InfoTip>说明</InfoTip>
        </Dialog>,
      );
      const input = screen.getByRole('textbox', { name: '名称' });
      const tip = () => screen.getByRole('tooltip', { hidden: true });
      fireEvent.mouseEnter(screen.getByRole('button', { name: '说明' }).parentElement as HTMLElement);
      expect(tip().hidden).toBe(false);
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(tip().hidden).toBe(true);
      expect(onClose).not.toHaveBeenCalled();
    });

    it('follows the ⓘ on scroll and resize and flips above it near the bottom edge', () => {
      let btnRect = { top: 80, bottom: 100, left: 40 };
      const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const r = this.getAttribute('role') === 'tooltip' ? { top: 0, bottom: 40, left: 0 } : btnRect;
        return { ...r, right: r.left + 20, x: r.left, y: r.top, width: 20, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
      });
      try {
        render(<InfoTip defaultOpen>说明</InfoTip>);
        const tip = screen.getByRole('tooltip');
        expect(tip.style.top).toBe('104px');
        btnRect = { top: 300, bottom: 320, left: 40 };
        fireEvent.scroll(window);
        expect(tip.style.top).toBe('324px');
        btnRect = { top: window.innerHeight - 30, bottom: window.innerHeight - 10, left: 40 };
        fireEvent(window, new Event('resize'));
        expect(tip.style.top).toBe(`${window.innerHeight - 30 - 4 - 40}px`);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
