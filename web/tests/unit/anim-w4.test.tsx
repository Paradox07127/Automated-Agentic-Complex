import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Fold } from '../../src/ui';
import { ExpandRow } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const css = (name: string) => readFileSync(resolve(__dirname, '../../src/ui', name), 'utf8');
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

  it.each(['Fold.module.css', 'game/ExpandRow.module.css'])('%s opens on cell-in/enter, shuts on panel-out/exit, and stops both under reduced motion', (file) => {
    const s = css(file);
    expect(s).toContain('animation: reveal-open var(--ef-dur-g-cell-in) var(--ef-ease-g-enter) both;');
    expect(s).toContain('animation: reveal-shut var(--ef-dur-g-panel-out) var(--ef-ease-g-exit) both;');
    expect(s).toContain('transition: transform var(--ef-dur-base) var(--ef-ease-g-enter);');
    const media = s.slice(s.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(media).toMatch(/\.reveal\[data-closing\] \{\s*animation: none;/);
    expect(s).toContain(':global([data-reduce-motion]) .reveal[data-closing]');
    expect(s).toContain(':global(.still) .reveal[data-closing]');
  });
});

describe('W4 motion stylesheets', () => {
  const files = ['Fold.module.css', 'game/ExpandRow.module.css', 'Btn.module.css', 'ErrBar.module.css', 'Banner.module.css', 'game/StatusLamp.module.css', 'game/StatusMark.module.css', 'game/StateStrip.module.css'];

  it.each(files)('%s writes no literal duration in an animation or transition', (file) => {
    const lines = css(file)
      .split('\n')
      .filter((l) => /animation|transition|^\s+(color|background-color|box-shadow|opacity|transform) var/.test(l));
    for (const l of lines) expect(l).not.toMatch(/\b\d*\.?\d+m?s\b/);
  });

  it('Btn busy hatch slides on the hatch time, linear, and stops under reduced motion', () => {
    const s = css('Btn.module.css');
    expect(s).toContain('animation: btn-hatch var(--ef-dur-g-hatch) linear infinite;');
    expect(s.slice(s.indexOf('@media (prefers-reduced-motion: reduce)'))).toMatch(/\.btn\[aria-busy='true'\]::before \{\s*animation: none;/);
    expect(s).toContain(":global([data-reduce-motion]) .btn[aria-busy='true']::before");
  });

  it('ErrBar fades in and flickers its words on in three flicker steps; Banner fades in', () => {
    const e = css('ErrBar.module.css');
    expect(e).toContain('animation: bar-in var(--ef-dur-g-cell-in) var(--ef-ease-g-fade) both;');
    expect(e).toContain('animation: bar-flicker calc(var(--ef-dur-g-flicker-step) * 3) linear var(--ef-dur-g-cell-in) both;');
    expect(css('Banner.module.css')).toContain('animation: banner-in var(--ef-dur-g-cell-in) var(--ef-ease-g-fade) both;');
  });

  it('StatusLamp blinks on the pulse time and fades its colours on the button time', () => {
    const s = css('game/StatusLamp.module.css');
    expect(s).toContain('animation: sl-blink var(--ef-dur-g-pulse) steps(2) infinite;');
    expect(s).toContain('transition: color var(--ef-dur-g-btn) var(--ef-ease-g-fade);');
    expect(s).toContain('background-color var(--ef-dur-g-btn) var(--ef-ease-g-fade)');
  });
});
