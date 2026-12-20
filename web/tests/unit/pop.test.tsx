import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Btn } from '../../src/ui';
import { Pop } from '../../src/ui/game';

afterEach(cleanup);

describe('Pop', () => {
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
