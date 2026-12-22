import { act as flush, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { GrantGuideState } from '../../../protocol/ui-bridge/shell.mts';
import { GrantRoot } from '../../src/surfaces/desktop/GrantRoot';
import { stubMatchMedia } from './mediaStub';

// 拖进系统设置: the card under System Settings' window, its success mark only for a grant that reads granted.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const STATE: GrantGuideState = {
  phase: 'wait', kind: 'screenRecording', drop: true, app: 'Agentic Complex', icon: '',
  anchor: { x: 100, y: 100, width: 600, height: 500 }, from: null, shown: true,
};

function mountGrant() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let push: ((s: GrantGuideState) => void) | null = null;
  vi.spyOn(bridge.grant, 'onState').mockImplementation((cb) => ((push = cb), () => {}));
  render(<GrantRoot />);
  return { bridge, push: (s: Partial<GrantGuideState>) => flush(async () => push?.({ ...STATE, ...s })) };
}

const card = () => document.querySelector('section')!;

describe('拖进系统设置', () => {
  it('shows no success mark when the card is closed without a grant', async () => {
    const g = mountGrant();
    await g.push({ phase: 'wait' });
    await g.push({ phase: 'leave' });
    expect(card().hasAttribute('data-granted')).toBe(false);
    expect(card().textContent).not.toContain('已允许');
  });

  it('keeps the success mark while a granted card flies back', async () => {
    const g = mountGrant();
    await g.push({ phase: 'wait' });
    await g.push({ phase: 'granted' });
    await g.push({ phase: 'leave' });
    expect(card().hasAttribute('data-granted')).toBe(true);
  });
});
