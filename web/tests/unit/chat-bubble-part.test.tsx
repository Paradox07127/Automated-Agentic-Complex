// The shared chat bubble: hers, the user's and a thinking one, each with or without the head beside it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bubble } from '../../src/ui/game';

afterEach(cleanup);

const root = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-stub="Bubble"]')!;

describe('Bubble', () => {
  it('draws her bubble beside her head, the head her picture', () => {
    const { container } = render(<Bubble head="/h.png" name="祀">构建失败在第 42 行。</Bubble>);
    expect(root(container).dataset.kind).toBe('her');
    expect(screen.getByText('构建失败在第 42 行。').closest('[data-bub]')).not.toBeNull();
    expect(container.querySelector('[data-head] img')?.getAttribute('src')).toBe('/h.png');
  });

  it('shows the name\'s first character when the picture is missing or does not load', () => {
    const { container } = render(<Bubble head="/missing.png" name="祀">在吗</Bubble>);
    fireEvent.error(container.querySelector('[data-head] img')!);
    expect(container.querySelector('[data-head]')?.textContent).toBe('祀');
  });

  it('draws the user\'s bubble on the other side', () => {
    const { container } = render(<Bubble kind="me">帮我补上吧</Bubble>);
    expect(root(container).dataset.kind).toBe('me');
    expect(container.querySelector('[data-head]')).not.toBeNull();
  });

  it('draws a thinking bubble', () => {
    const { container } = render(<Bubble kind="think">在想…</Bubble>);
    expect(root(container).dataset.kind).toBe('think');
    expect(screen.getByText('在想…')).toBeTruthy();
  });

  it('keeps the head\'s room empty after the first of a run, and drops it with head={false}', () => {
    const later = render(<Bubble first={false} name="祀">第二条</Bubble>);
    expect(later.container.querySelector('[data-head-slot]')).not.toBeNull();
    expect(later.container.querySelector('[data-head]')).toBeNull();
    later.unmount();
    const bare = render(<Bubble kind="me" head={false}>看一下</Bubble>);
    expect(bare.container.querySelector('[data-head-slot]')).toBeNull();
  });

  it('passes focus and the menu keys to the bubble itself', () => {
    const onContextMenu = vi.fn();
    const onKeyDown = vi.fn();
    render(<Bubble tabIndex={0} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>好</Bubble>);
    const bub = screen.getByText('好').closest<HTMLElement>('[data-bub]')!;
    expect(bub.tabIndex).toBe(0);
    fireEvent.contextMenu(bub);
    fireEvent.keyDown(bub, { key: 'F10', shiftKey: true });
    expect([onContextMenu.mock.calls.length, onKeyDown.mock.calls.length]).toEqual([1, 1]);
  });
});
