import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Fold } from '../../src/ui';
import { ExpandRow } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const tick = () => new Promise((r) => setTimeout(r));

/** jsdom runs no CSS: report the exit animation on the closing copy so the copy waits for its animationend. */
function exitPlays() {
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) =>
    el.hasAttribute('data-closing') ? ({ animationName: 'reveal-shut' } as CSSStyleDeclaration) : real(el),
  );
}

describe('Fold and ExpandRow open and shut', () => {
  beforeEach(() => {
    sessionStorage.clear();
    location.hash = '#/overview';
  });

  it('Fold keeps a hidden copy of the body while it shuts, then drops it on animationend', async () => {
    exitPlays();
    const { container } = render(
      <Fold label="做完了" rows={6} defaultOpen>
        <p>第 1 条</p>
      </Fold>,
    );
    fireEvent.click(screen.getByRole('button', { name: /做完了/ }));
    await tick();
    const ghost = container.querySelector<HTMLElement>('[data-closing]');
    expect(ghost?.textContent).toBe('第 1 条');
    expect(ghost?.getAttribute('aria-hidden')).toBe('true');
    expect(ghost?.querySelector('[id]')).toBeNull();
    expect(screen.getByText('第 1 条').closest('[data-closing]')).toBe(ghost);
    fireEvent.animationEnd(ghost!);
    expect(container.querySelector('[data-closing]')).toBeNull();
  });

  it('ExpandRow keeps a hidden copy of the body while it shuts, then drops it on animationend', async () => {
    exitPlays();
    const { container } = render(<ExpandRow body="新增：周报" defaultOpen>{'14:02'}</ExpandRow>);
    fireEvent.click(screen.getByRole('button'));
    await tick();
    const ghost = container.querySelector<HTMLElement>('[data-closing]');
    expect(ghost?.textContent).toBe('新增：周报');
    fireEvent.animationEnd(ghost!);
    expect(container.querySelector('[data-closing]')).toBeNull();
  });

  it('drops the copy at once when no exit animation runs (reduced motion)', async () => {
    const { container } = render(
      <Fold label="做完了" rows={6} defaultOpen>
        <p>第 1 条</p>
      </Fold>,
    );
    fireEvent.click(screen.getByRole('button', { name: /做完了/ }));
    await tick();
    expect(container.querySelector('[data-closing]')).toBeNull();
  });
});
