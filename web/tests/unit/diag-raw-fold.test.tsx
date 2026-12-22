// 诊断 › 状态 redraws about once a second for new samples; the raw /diag/state under it is the same until a new state arrives.
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { RawFold } from '../../src/features/trace';
import { DIAG_STATE } from '../../src/mock/diag';
import { InternalState } from '../../src/pages/diag/InternalState';
import { WithQuery } from './withQuery';
import '../../src/i18n';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('writes the raw state out again only when a new state arrives, not on each redraw', () => {
  const stringify = vi.spyOn(JSON, 'stringify');
  const written = () => stringify.mock.calls.filter(([v, , space]) => v === DIAG_STATE && space === 2).length;
  function Page({ tick }: { tick: number }) {
    return <div data-tick={tick}><InternalState d={DIAG_STATE} /></div>;
  }
  const { rerender } = render(<Page tick={0} />, { wrapper: WithQuery });
  expect(written()).toBe(1);
  rerender(<Page tick={1} />);
  expect(written()).toBe(1);
});

it('splits the same raw text into lines once, folded or open, however often the page redraws', () => {
  const raw = '{\n  "turn": null,\n  "gate": {}\n}\n';
  const split = vi.spyOn(String.prototype, 'split');
  const counted = () => split.mock.contexts.filter((s) => String(s) === raw.replace(/\n$/, '')).length;
  for (const open of [false, true]) {
    function Page({ tick }: { tick: number }) {
      return <div data-tick={tick}><RawFold raw={raw} defaultOpen={open} /></div>;
    }
    const { rerender, unmount } = render(<Page tick={0} />);
    const once = counted();
    expect(once).toBeGreaterThan(0);
    rerender(<Page tick={1} />);
    expect(counted()).toBe(once);
    unmount();
    split.mockClear();
  }
});
