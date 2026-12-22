import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState, type ReactNode } from 'react';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextMenu, Dialog, Menu, SearchField, Select, type MenuItem } from '../../src/ui';
import { InfoTip } from '../../src/ui/InfoTip';
import { useExitFade } from '../../src/ui/overlay';
import { Sheet } from '../../src/ui/Sheet';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

  it('does not run disabled items and shows why', () => {
    render(<Menu label="管理" items={items} />);
    fireEvent.click(screen.getByRole('button', { name: /管理/ }));
    const item = screen.getByRole('menuitem', { name: /归档/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('先停止任务');
    fireEvent.click(item);
    expect(archive).not.toHaveBeenCalled();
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

  it('closes when Tab leaves a menu opened by a click, and Esc in the next field is that field’s again', () => {
    const onEsc = vi.fn();
    render(
      <>
        <Menu label="管理" items={items} />
        <input aria-label="数量" onKeyDown={(e) => e.key === 'Escape' && onEsc()} />
      </>,
    );
    const trigger = screen.getByRole('button', { name: /管理/ });
    fireEvent.click(trigger);
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
    const field = screen.getByRole('textbox', { name: '数量' });
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(onEsc).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
  });
});

describe('ContextMenu', () => {
  const items = (run = vi.fn()): MenuItem[] => [
    { kind: 'item', label: '置顶', onSelect: run },
    { kind: 'sep' },
    { kind: 'item', label: '删除…', danger: true },
  ];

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

  it('stays open while a list beside its point scrolls, and closes when the box under its point does', () => {
    const onClose = vi.fn();
    const box = (top: number) => {
      const el = document.body.appendChild(document.createElement('div'));
      el.getBoundingClientRect = () => ({ left: 0, right: 400, top, bottom: top + 300, width: 400, height: 300, x: 0, y: top, toJSON: () => ({}) });
      return el;
    };
    const stream = box(100);
    const holder = box(0);
    render(<ContextMenu label="管理" items={items()} at={{ x: 10, y: 50 }} onClose={onClose} />);
    fireEvent.scroll(stream);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.scroll(holder);
    expect(onClose).toHaveBeenCalledTimes(1);
    stream.remove();
    holder.remove();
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

  it('does not keep the control last pressed alive once it has left the page', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const pressed = (() => {
      const b = document.createElement('button');
      document.body.append(b);
      fireEvent.pointerDown(b);
      b.remove();
      return new WeakRef(b);
    })();
    // A WeakRef holds its target until the current job ends.
    await new Promise((r) => setTimeout(r, 0));
    gc();
    expect(pressed.deref()).toBeUndefined();
  });

  it('drops the closing copy when its exit is cancelled', async () => {
    function Faded() {
      const ref = useRef<HTMLDivElement>(null);
      useExitFade(ref);
      return <div ref={ref} style={{ animationName: 'fade-out' }} />;
    }
    const at = (on: boolean) => <div data-testid="host">{on && <Faded />}</div>;
    const view = render(at(true));
    view.rerender(at(false));
    await act(async () => {});
    const ghost = screen.getByTestId('host').querySelector('[data-closing]');
    expect(ghost).not.toBeNull();
    fireEvent(ghost!, new Event('animationcancel'));
    expect(screen.getByTestId('host').querySelector('[data-closing]')).toBeNull();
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

      it('scrolls the control Tab reaches into view', () => {
        const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
        render(<Harness kind={kind} />);
        const { dialog } = openFrom();
        const inside = Array.from(dialog.querySelectorAll<HTMLElement>('button, input'));
        inside[0]?.focus();
        scroll.mockClear();
        fireEvent.keyDown(inside[0] as HTMLElement, { key: 'Tab' });
        expect(document.activeElement).toBe(inside[1]);
        expect(scroll.mock.contexts.at(-1)).toBe(inside[1]);
        expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' });
        scroll.mockRestore();
      });

      it('leaves Esc to an input method that is composing', () => {
        const onClose = vi.fn();
        render(<Harness kind={kind} onClose={onClose} />);
        openFrom();
        const box = screen.getByRole('textbox', { name: '名称' });
        fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(box, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      it('Esc in a search box with text clears it and keeps the overlay; a second Esc closes it', () => {
        const onClose = vi.fn();
        render(
          <Harness kind={kind} onClose={onClose}>
            <SearchField value="动作" label="搜索帮助" />
          </Harness>,
        );
        openFrom();
        const box = screen.getByRole('textbox', { name: '搜索帮助' }) as HTMLInputElement;
        fireEvent.keyDown(box, { key: 'Escape' });
        expect(box.value).toBe('');
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(box, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      it('the search box clear key leaves focus in the box, inside the overlay', () => {
        render(
          <Harness kind={kind}>
            <SearchField value="动作" label="搜索帮助" />
          </Harness>,
        );
        const { dialog } = openFrom();
        const clear = screen.getByRole('button', { name: '清除搜索' });
        // Chromium focuses a clicked button; jsdom does not.
        clear.focus();
        fireEvent.click(clear);
        const box = screen.getByRole('textbox', { name: '搜索帮助' });
        expect(document.activeElement).toBe(box);
        expect(dialog.contains(document.activeElement)).toBe(true);
      });
    });
  }

  it('a press on the white band beside the content column does not close the dialog; one above or below it does', () => {
    const onClose = vi.fn();
    render(<Dialog open title="重命名动作" onClose={onClose} />);
    const scrim = document.querySelector<HTMLElement>('[data-stub="Dialog"]') as HTMLElement;
    const band = scrim.querySelector<HTMLElement>('[data-part="band"]') as HTMLElement;
    vi.spyOn(band, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 1200, 200));
    fireEvent.mouseDown(scrim, { clientX: 20, clientY: 200 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(scrim, { clientX: 20, clientY: 50 });
    expect(onClose).toHaveBeenCalledTimes(1);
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
  });
});

describe('Sheet exit', () => {
  it('slides out with its content still in it', async () => {
    const ghosts: HTMLElement[] = [];
    const watch = new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLElement && n.hasAttribute('data-closing')) ghosts.push(n);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    const { rerender } = render(
      <Sheet open title="日报">
        <p>今天做了三件事</p>
      </Sheet>,
    );
    rerender(
      <Sheet open={false} title="日报">
        <p>今天做了三件事</p>
      </Sheet>,
    );
    await Promise.resolve();
    await Promise.resolve();
    watch.disconnect();
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]!.textContent).toContain('今天做了三件事');
  });
});
