import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexSchematic } from '../../src/features/codex';
import styles from '../../src/features/codex/Schematics.module.css';

const ANIMATED = ['pulse', 'flow', 'scan', 'bar1', 'bar2', 'bar3'] as const;

describe('a feature schematic', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('pauses its endless animations while it is out of view or the window is hidden, and plays again when it is back', async () => {
    let notify: IntersectionObserverCallback = () => {};
    let target: Element | null = null;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) { notify = cb; }
      observe(el: Element) { target = el; }
      disconnect() {}
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    // The module's own rules, under the class names the test build gives them.
    const css = readFileSync(join(process.cwd(), 'src/features/codex/Schematics.module.css'), 'utf8')
      .replace(/\.(svg|pulse|flow|scan|bar1|bar2|bar3)\b/g, (_, k: 'svg' | (typeof ANIMATED)[number]) => `.${styles[k]}`)
      .replace(/:global\(([^)]*)\)/g, '$1');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    const stopped = (el: Element) =>
      [...sheet.sheet!.cssRules].some((r) => r instanceof CSSStyleRule && el.matches(r.selectorText) && r.style.getPropertyValue('animation-play-state') === 'paused');
    try {
      const { container } = render(<CodexSchematic id="light_ai" compact />);
      const svg = container.querySelector('svg')!;
      const moving = [...svg.querySelectorAll(ANIMATED.map((k) => `.${styles[k]}`).join(','))];
      const allStopped = (on: boolean) => {
        expect(svg.hasAttribute('data-paused')).toBe(on);
        expect(moving.map(stopped)).toEqual(moving.map(() => on));
      };
      const intersect = (on: boolean) => notify([{ target: target!, isIntersecting: on, intersectionRatio: on ? 1 : 0 } as IntersectionObserverEntry], {} as IntersectionObserver);
      expect(target).toBe(svg);
      expect(moving.length).toBeGreaterThan(0);
      allStopped(false);
      act(() => intersect(false));
      allStopped(true);
      act(() => intersect(true));
      allStopped(false);
      visibility.mockReturnValue('hidden');
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      allStopped(true);
      visibility.mockReturnValue('visible');
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      allStopped(false);
    } finally {
      sheet.remove();
    }
  });
});
