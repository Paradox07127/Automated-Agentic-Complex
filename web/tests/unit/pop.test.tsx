// Pop (yellow or dark head popup) and Dialog's alarm strip: focus kept inside, Esc and a press outside close it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Btn, Dialog } from '../../src/ui';
import { Pop } from '../../src/ui/game';

afterEach(cleanup);

describe('Pop', () => {
  it('is a modal dialog named by its title, focusing the first control in the body, not the close key', () => {
    render(
      <Pop open title="导入角色包" onClose={() => {}} actions={<><Btn variant="secondary">取消</Btn><Btn variant="primary">导入</Btn></>}>
        <p>包能读出来</p>
      </Pop>,
    );
    const dialog = screen.getByRole('dialog', { name: '导入角色包' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.dataset.head).toBe('yellow');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }));
  });

  it('keeps Tab inside, the close key included', () => {
    render(
      <>
        <button type="button">外面</button>
        <Pop open title="快捷键" head="dark" onClose={() => {}}>
          <Btn>复制</Btn>
        </Pop>
      </>,
    );
    const dialog = screen.getByRole('dialog', { name: '快捷键' });
    expect(dialog.dataset.head).toBe('dark');
    const copy = screen.getByRole('button', { name: '复制' });
    const close = screen.getByRole('button', { name: '关闭' });
    expect(document.activeElement).toBe(copy);
    fireEvent.keyDown(copy, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(copy);
  });

  it('closes on Esc, on the close key and on a press outside, but not on a press inside', () => {
    const onClose = vi.fn();
    render(
      <Pop open title="快捷键" head="dark" onClose={onClose}>
        <p>搜索</p>
      </Pop>,
    );
    fireEvent.mouseDown(screen.getByText('搜索'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    const scrim = document.querySelector('[data-stub="Pop"]')!;
    fireEvent.mouseDown(scrim);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('stays open on a press outside with keepOnScrim, and renders nothing closed', () => {
    const onClose = vi.fn();
    const { rerender } = render(<Pop open keepOnScrim title="导入角色包" onClose={onClose} />);
    fireEvent.mouseDown(document.querySelector('[data-stub="Pop"]')!);
    expect(onClose).not.toHaveBeenCalled();
    rerender(<Pop open={false} title="导入角色包" onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('gives focus back to the control that opened it', () => {
    const view = (open: boolean) => (
      <>
        <button type="button">打开</button>
        <Pop open={open} title="快捷键" head="dark" onClose={() => {}} />
      </>
    );
    const { rerender } = render(view(false));
    const opener = screen.getByRole('button', { name: '打开' });
    opener.focus();
    rerender(view(true));
    expect(document.activeElement).not.toBe(opener);
    rerender(view(false));
    expect(document.activeElement).toBe(opener);
  });
});

describe('Dialog alarm', () => {
  it('shows the alarm strip and names it as the dialog description', () => {
    render(<Dialog open title="清除全部记忆？" alarm="这个操作不能撤销" onClose={() => {}} />);
    const dialog = screen.getByRole('alertdialog', { name: '清除全部记忆？' });
    const strip = screen.getByText('这个操作不能撤销');
    expect(dialog.contains(strip)).toBe(true);
    expect(dialog.getAttribute('aria-describedby')).toBe(strip.id);
    expect(dialog.hasAttribute('data-alarm')).toBe(true);
  });

  it('has no strip without one', () => {
    render(<Dialog open title="派发任务" onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: '派发任务' });
    expect(dialog.hasAttribute('aria-describedby')).toBe(false);
    expect(dialog.hasAttribute('data-alarm')).toBe(false);
  });
});
