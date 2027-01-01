import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextMenu, Dialog, InfoTip, Menu, SearchField, Sheet } from '../../src/ui';

afterEach(cleanup);

it.each([['dialog', Dialog], ['sheet', Sheet]] as const)('a %s keeps what is typed when Esc only cancels an input-method candidate', (_, Overlay) => {
  const onClose = vi.fn();
  render(
    <Overlay open title="交派任务" onClose={onClose}>
      <input aria-label="名称" />
    </Overlay>,
  );
  const box = screen.getByRole('textbox');
  fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('a press on the white band beside the content does not close the dialog; one above it does', () => {
  const onClose = vi.fn();
  render(<Dialog open title="重命名动作" onClose={onClose} />);
  const scrim = screen.getByRole('dialog').parentElement!;
  vi.spyOn(scrim.querySelector('[data-part="band"]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 1200, 200));
  fireEvent.mouseDown(scrim, { clientX: 20, clientY: 200 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.mouseDown(scrim, { clientX: 20, clientY: 50 });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('a confirm over a sheet keeps Tab inside, and Esc closes the top layer only', () => {
  function Stacked() {
    const [sheet, setSheet] = useState(true);
    const [dialog, setDialog] = useState(true);
    return (
      <Sheet open={sheet} title="任务详情" onClose={() => setSheet(false)}>
        <button type="button">停止</button>
        <Dialog open={dialog} title="确认停止" onClose={() => setDialog(false)} footer={<button type="button">停止任务</button>}>
          <input aria-label="原因" />
        </Dialog>
      </Sheet>
    );
  }
  render(<Stacked />);
  const dialog = screen.getByRole('dialog', { name: '确认停止' });
  const field = screen.getByRole('textbox');
  field.focus();
  field.blur();
  fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(field);
  for (let i = 0; i < 4; i++) {
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '确认停止' })).toBeNull();
  expect(screen.getByRole('dialog', { name: '任务详情' })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('Esc dismisses the input method, tip, search and dialog one at a time', () => {
  function Search() {
    const [query, setQuery] = useState('挥手');
    const [open, setOpen] = useState(true);
    return <Dialog open={open} title="导入动作" onClose={() => setOpen(false)}>
      <InfoTip label="说明">只看本机</InfoTip>
      <SearchField label="搜索" value={query} onChange={setQuery} />
    </Dialog>;
  }
  render(<Search />);
  const tip = screen.getByRole('button', { name: '说明' });
  act(() => tip.focus());
  fireEvent.keyDown(tip, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('tooltip')).toBeTruthy();
  fireEvent.keyDown(tip, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  const input = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
  expect(input.value).toBe('挥手');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('focus goes back to a field that dropped it on Enter before the dialog opened', () => {
  const page = (open: boolean) => <><input aria-label="名称" /><Dialog open={open} title="确认" onClose={() => {}} /></>;
  const { rerender } = render(page(false));
  const field = screen.getByRole('textbox', { name: '名称' });
  fireEvent.pointerDown(field);
  rerender(page(true));
  rerender(page(false));
  expect(document.activeElement).toBe(field);
});

it('a menu opened again while the last one still fades is the only one with its id', async () => {
  const real = window.getComputedStyle.bind(window);
  const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => Object.assign(real(el, pseudo), { animationName: 'out' }));
  render(<Menu label="管理" items={[{ kind: 'item', label: '归档', onSelect: vi.fn() }]} />);
  const key = screen.getByRole('button', { name: '管理' });
  fireEvent.click(key);
  const id = key.getAttribute('aria-controls')!;
  await act(async () => void fireEvent.click(key));
  expect(document.querySelectorAll('[data-closing]')).toHaveLength(1);
  fireEvent.click(key);
  expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
  style.mockRestore();
});

it.each([['dialog', Dialog], ['sheet', Sheet]] as const)('Tab out of a menu whose key is the last control of a %s stays inside it', (_, Overlay) => {
  render(
    <Overlay open title="导入动作" onClose={() => {}}>
      <input aria-label="名称" />
      <Menu label="更多" items={[{ kind: 'item', label: '删除' }]} />
    </Overlay>,
  );
  fireEvent.click(screen.getByRole('button', { name: '更多' }));
  const item = screen.getByRole('menuitem');
  fireEvent.mouseEnter(item);
  expect(document.activeElement).toBe(item);
  // false: the key was taken, so the browser does not move on from the trigger, out of the overlay.
  expect(fireEvent.keyDown(item, { key: 'Tab' })).toBe(false);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(screen.getByRole('button', { name: '更多' }));
});

it('a long context menu scrolls without closing; the page scrolling under it closes it', () => {
  const onClose = vi.fn();
  const at = { x: 20, y: 20 };
  render(<div data-testid="page"><ContextMenu label="加到列表" at={at} items={[{ kind: 'item', label: '练习' }]} onClose={onClose} /></div>);
  const over = new DOMRect(0, 0, 400, 400);
  const menu = screen.getByRole('menu'), page = screen.getByTestId('page');
  for (const el of [menu, page]) vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(over);
  fireEvent.scroll(menu);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.scroll(page);
  expect(onClose).toHaveBeenCalledTimes(1);
});
