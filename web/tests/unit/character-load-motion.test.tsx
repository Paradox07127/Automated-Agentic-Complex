// 角色页的切换动效: the switch veil's loading line and its fade out.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import type { SwitchState } from '../../src/pages/character/useSwitch';

const noop = () => {};
const target = { id: 'si', name: '示例乙' } as Extract<SwitchState, { phase: 'running' }>['target'];
const props: StageProps = { name: '示例甲', activity: null, offline: false, backoff: null, onRestart: noop, sw: { phase: 'idle' }, currentName: '示例甲', onRetry: noop, onDismiss: noop };

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('switch veil', () => {
  it('runs an unknown loading line under its two lines while the switch runs, none once it failed', () => {
    const { rerender } = render(<Stage {...props} sw={{ phase: 'running', target } as SwitchState} />);
    const veil = screen.getByRole('status');
    const bar = veil.querySelector('[data-stub="LoadBar"]');
    expect(bar?.previousElementSibling?.textContent).toBe('输入暂停');
    rerender(<Stage {...props} sw={{ phase: 'failed', target, stage: 1, reason: '超时' } as SwitchState} />);
    expect(screen.getByRole('alert').querySelector('[data-stub="LoadBar"]')).toBeNull();
  });

  it('leaves a closing copy of the veil until its fade out ends', async () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ animationName: 'ovl-out', getPropertyValue: () => '' }) as unknown as CSSStyleDeclaration);
    const { rerender } = render(<Stage {...props} sw={{ phase: 'running', target } as SwitchState} />);
    rerender(<Stage {...props} sw={{ phase: 'idle' }} />);
    await act(async () => {});
    const ghost = document.querySelector('[data-closing]') as HTMLElement;
    expect(ghost?.textContent).toContain('正在切换至 示例乙');
    expect(ghost.getAttribute('aria-hidden')).toBe('true');
    act(() => void ghost.dispatchEvent(new Event('animationend')));
    expect(document.querySelector('[data-closing]')).toBeNull();
  });
});
