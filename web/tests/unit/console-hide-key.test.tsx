import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { Keys } from '../../src/surfaces/desktop/cmd/console/Tiles';
import { stubMatchMedia } from './mediaStub';

// Hiding her stops the renderer, so the console's 隐藏角色 key must stay pressable to show her again.

stubMatchMedia();
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const STATE: DesktopState = {
  hidden: true, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [],
  hotkeys: { hk_quick: '⌃Space', hk_hide: '⌃⌥H' },
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'stopped', pid: null }, voice: 'on' },
  computerUseActive: false, plugins: ['light_ai'],
};

function keys(state: DesktopState) {
  window.agenticComplex = createFakeBridge({ surface: 'stack', still: true });
  render(<Keys state={state} offline={false} noAvatar tight={false} quickInput={() => {}} quickBusy={false} say={() => {}} />);
}

describe('控制台 隐藏角色 key with no renderer', () => {
  it('stays enabled while she is hidden so it can show her', () => {
    keys(STATE);
    const key = screen.getByRole('button', { name: /隐藏角色/ }) as HTMLButtonElement;
    expect(key.disabled).toBe(false);
    expect(key.textContent).toContain('已隐藏');
  });

  it('is off while she is shown but the renderer is not running', () => {
    keys({ ...STATE, hidden: false });
    expect((screen.getByRole('button', { name: /隐藏角色/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
