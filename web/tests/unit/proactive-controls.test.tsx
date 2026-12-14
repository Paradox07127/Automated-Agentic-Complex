import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import type { Native } from '../../src/pages/settings/native';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { SettingsHost } from './settingsHarness';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.agenticComplex;
  window.location.hash = '';
});

let native: Native;

function Harness({ children }: { children: ReactNode }) {
  return <SettingsHost native={native}>{children}</SettingsHost>;
}

describe('settings › 通用 › 通知送达', () => {
  beforeEach(async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    native = await demoNative(null);
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockResolvedValue({ status: 200, body: { muted: [] } });
  });

  it('makes each kind one radio group: one Tab stop on its level, → picks the next level', async () => {
    render(
      <Harness>
        <GeneralGroup />
      </Harness>,
    );
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: /各类通知/ })));
    const done = await screen.findByRole('radiogroup', { name: '完成' });
    const dots = () => within(done).getAllByRole('radio');
    expect(dots().filter((d) => d.tabIndex === 0)).toHaveLength(1);
    const at = dots().findIndex((d) => d.getAttribute('aria-checked') === 'true');
    expect(dots()[at]!.tabIndex).toBe(0);
    await act(async () => void fireEvent.keyDown(dots()[at]!, { key: 'ArrowRight' }));
    const next = (at + 1) % dots().length;
    expect(dots()[next]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(dots()[next]);
    expect(dots().filter((d) => d.tabIndex === 0)).toEqual([dots()[next]]);
  });
});
