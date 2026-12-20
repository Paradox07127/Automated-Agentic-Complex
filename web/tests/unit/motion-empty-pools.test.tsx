import { cleanup, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { click, inspector, mount, pick, PAT, save, toView, trigger, WAVE } from './graphPage';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('an empty-pack pool on 动作编排', () => {
  it('has a trigger that draws nothing yet, shows her proposals, and saves the one taken', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount();
    await toView('点击与进场');
    const cheek = await waitFor(() => {
      const t = trigger('点击脸颊');
      expect(t).toBeTruthy();
      return t;
    });
    const ins = await pick(cheek);
    expect(ins.querySelectorAll('[data-entry]')).toHaveLength(0);
    expect(ins.textContent).toContain('角色建议');
    expect([...ins.querySelectorAll<HTMLElement>('[data-proposal]')].map((x) => x.dataset.proposal)).toEqual([PAT, WAVE]);
    await click(within(ins.querySelector<HTMLElement>(`[data-proposal="${PAT}"]`)!).getByRole('button', { name: '采纳' }));
    expect([...inspector().querySelectorAll<HTMLElement>('[data-entry]')].map((x) => x.dataset.entry)).toEqual([PAT]);
    await save();
    expect(set.mock.lastCall![1].pools).toEqual({ 'click.cheek': [{ clip: PAT, weight: 1 }] });
  });
});
