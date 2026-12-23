import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { Dialog, InfoTip, SearchField, Sheet } from '../../src/ui';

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
  screen.getByRole('textbox').focus();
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

it('Esc on an open tip or a filled search box leaves the dialog around it open', () => {
  const onClose = vi.fn(), onChange = vi.fn();
  render(
    <Dialog open title="导入动作" onClose={onClose}>
      <InfoTip label="说明">只看本机</InfoTip>
      <SearchField label="搜索" value="挥手" onChange={onChange} />
    </Dialog>,
  );
  const tip = screen.getByRole('button', { name: '说明' });
  act(() => tip.focus());
  fireEvent.keyDown(tip, { key: 'Escape' });
  fireEvent.keyDown(screen.getByRole('textbox', { name: '搜索' }), { key: 'Escape' });
  expect(onChange).toHaveBeenCalledWith('');
  expect(onClose).not.toHaveBeenCalled();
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
