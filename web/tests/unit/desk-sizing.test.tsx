import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { useContentSize } from '../../src/surfaces/desktop/hooks/useContentSize';
import { stubMatchMedia } from './mediaStub';

// The desktop panels size themselves from what native gives them, not from their own window.

stubMatchMedia();
document.documentElement.dataset.surface = 'stack';

const resizeObserver = globalThis.ResizeObserver;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (resizeObserver) globalThis.ResizeObserver = resizeObserver;
  else delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  delete window.agenticComplex;
  window.location.hash = '';
});

function stackBridge(): AgenticComplexBridge {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return bridge;
}

describe('useContentSize', () => {
  let size = { width: 0, height: 0 };
  let observed: () => void = () => {};

  function Panel() {
    const ref = useRef<HTMLDivElement>(null);
    useContentSize(ref);
    return <div ref={ref} />;
  }

  it('skips 1 px jitter and reports a change of 2 px, rounded', () => {
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        observed = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...size, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, toJSON: () => ({}) }));
    const bridge = stackBridge();
    const sent = vi.spyOn(bridge.window, 'setContentSize').mockImplementation(() => {});
    size = { width: 464, height: 54.4 };
    render(<Panel />);
    expect(sent.mock.calls).toEqual([[{ width: 464, height: 54 }]]);
    for (const height of [55, 54, 55.4, 53.6, 55]) {
      size = { width: 464, height };
      observed();
    }
    expect(sent).toHaveBeenCalledTimes(1);
    size = { width: 464, height: 56 };
    observed();
    expect(sent.mock.calls.at(-1)).toEqual([{ width: 464, height: 56 }]);
  });

  it('sends no empty size when the panel collapses', () => {
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        observed = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...size, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, toJSON: () => ({}) }));
    const bridge = stackBridge();
    const sent = vi.spyOn(bridge.window, 'setContentSize').mockImplementation(() => {});
    size = { width: 0, height: 0 };
    render(<Panel />);
    size = { width: 356, height: 349 };
    observed();
    size = { width: 356, height: 0 };
    observed();
    size = { width: 356, height: 349 };
    observed();
    expect(sent.mock.calls).toEqual([[{ width: 356, height: 349 }]]);
  });
});
