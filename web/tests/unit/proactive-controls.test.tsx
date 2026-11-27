import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import type { Native } from '../../src/pages/settings/native';
import { SpeakGroup } from '../../src/pages/settings/groups/Speak';
import { useSettingsModel } from '../../src/pages/settings/model';

// The muted kinds in 设置 › 声音; the bubble's 关闭此类 is in bubble.test.tsx.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.agenticComplex;
  window.location.hash = '';
});

let native: Native;

function Harness({ children }: { children: ReactNode }) {
  const model = useSettingsModel({}, { native, runtime: null });
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff: false,
    hl: null,
    demo: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native,
    runtime: null,
    runtimeChecking: false,
    recheckRuntime: async () => null,
    models: null,
    diag: diagView(null),
    blacklist: null,
    scopes: [],
    reload: () => {},
    perms: PERMISSIONS,
    recheckPerms: async () => 'denied',
    goRow: () => {},
    goPage: () => {},
  };
  return <SettingsCtx.Provider value={ctx}>{children}</SettingsCtx.Provider>;
}

describe('settings › 声音 › muted kinds', () => {
  beforeEach(async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    native = await demoNative(null);
  });

  it('says once, under 会不会主动找你, that thoughts come with 主动', async () => {
    native = { ...native, saved: { ...native.saved, speakUp: false } };
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockResolvedValue({ status: 200, body: { muted: [] } });
    const { container } = render(<Harness><SpeakGroup /></Harness>);
    await act(async () => {});
    expect(screen.queryByText('想法需要打开「主动发言」')).toBeNull();
    expect(container.textContent?.match(/关联思考/g)).toHaveLength(1);
    expect(container.querySelector('[data-row="speakWhen"]')?.textContent).toContain('关联思考');
  });

  it('has no row of muted kinds and never reads /proactive/mutes', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockResolvedValue({ status: 200, body: { muted: ['comment'] } });
    const { container } = render(
      <Harness>
        <SpeakGroup />
      </Harness>,
    );
    await act(async () => {});
    expect(container.querySelector('[data-row="mutes"]')).toBeNull();
    expect(screen.queryByText('已关闭的主动交互类别')).toBeNull();
    expect(request.mock.calls.some(([, path]) => path === '/proactive/mutes')).toBe(false);
  });
});

describe('settings › 声音 › 通知送达', () => {
  beforeEach(async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    native = await demoNative(null);
    vi.spyOn(window.agenticComplex!.agentd, 'request').mockResolvedValue({ status: 200, body: { muted: [] } });
  });

  it('makes each kind one radio group: one Tab stop on its level, → picks the next level', async () => {
    render(
      <Harness>
        <SpeakGroup />
      </Harness>,
    );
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
