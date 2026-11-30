// 角色页的载入和切换动效: the switch veil's loading line and fade out, the import bars on the shared LoadBar; jsdom runs no CSS animation, so the motion is read from the stylesheets as text.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { ImportRun } from '../../src/features/character/ImportRun';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import type { SwitchState } from '../../src/pages/character/useSwitch';

const read = (name: string) => readFileSync(resolve(__dirname, '../../src', name), 'utf8');
/** The declarations of the first rule whose selector list is exactly `sel`. */
const rule = (css: string, sel: string) => {
  const i = css.indexOf(`\n${sel} {`);
  expect(i, sel).toBeGreaterThanOrEqual(0);
  return css.slice(i, css.indexOf('}', i));
};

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
    expect(bar?.hasAttribute('data-indeterminate')).toBe(true);
    expect(bar?.getAttribute('data-tone')).toBe('dark');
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

  it('fades the veil in and out on the panel tokens, the preview bar in on the cell token, and neither with reduced motion', () => {
    const css = read('pages/character/Stage.module.css');
    expect(rule(css, '.ovl')).toMatch(/ovl-in var\(--ef-dur-g-panel-in\) var\(--ef-ease-g-enter\)/);
    expect(rule(css, '.ovl[data-closing]')).toMatch(/ovl-out var\(--ef-dur-g-panel-out\) var\(--ef-ease-g-exit\)/);
    expect(rule(css, '.load')).toMatch(/cell-fade var\(--ef-dur-g-cell-in\) var\(--ef-ease-g-fade\)/);
    expect(css).toMatch(/:global\(\[data-reduce-motion\]\) \.ovl\[data-closing\],[^{]*\{\s*animation: none;/);
  });
});

describe('import bars', () => {
  it('ImportRun draws the shared LoadBar at its share, light on its dark plate', () => {
    render(<ImportRun state={{ running: true, kind: 'package', title: 'jsspsi', stage: 'validate', fraction: 0.35 }} />);
    const bar = screen.getByRole('progressbar', { name: '正在载入 校验' });
    expect(bar.getAttribute('data-stub')).toBe('LoadBar');
    expect(bar.getAttribute('aria-valuenow')).toBe('35');
    expect(bar.getAttribute('data-tone')).toBe('dark');
  });

  it('the import stylesheets keep no bar of their own', () => {
    expect(read('pages/character/LookImport.module.css')).not.toMatch(/\.pbar/);
    const run = read('features/character/ImportRun.module.css');
    expect(run).not.toMatch(/@keyframes|transition|rgb\(/);
  });
});
