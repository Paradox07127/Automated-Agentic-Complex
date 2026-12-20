import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { Band } from '../../src/pages/settings/Band';
import { ProactiveRows, VoiceRows } from '../../src/pages/settings/groups/Speak';
import type { Native } from '../../src/pages/settings/native';
import { setDevMode } from '../../src/shell/devMode';
import { SettingsHost } from './settingsHarness';

const SpeakGroup = () => (
  <>
    <Band plugin="voice">
      <VoiceRows />
    </Band>
    <ProactiveRows />
  </>
);

let native: Native;

function Harness({ children }: { children: ReactNode }) {
  return (
    <SettingsHost native={native} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
  );
}

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  setDevMode(false);
});

afterEach(() => {
  cleanup();
  setDevMode(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.agenticComplex;
});

describe('主动交互 and developer proactive readout', () => {
  it('reads 主动交互 off by default and sends PUT /proactive/settings {"companion_mode": true} with 自动触发, false with 仅响应对话', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness>
        <SpeakGroup />
      </Harness>,
    );
    const seg = await screen.findByRole('radiogroup', { name: '主动交互' });
    await act(async () => {});
    const active = within(seg).getByRole('radio', { name: '均衡' });
    expect(active.getAttribute('aria-checked')).toBe('false');
    // What 自动触发 does sits in the row's ⓘ; the line under 仅响应对话 says results and reminders still arrive.
    const row = within(document.getElementById('set-speakWhen')!);
    expect(row.getByRole('tooltip', { hidden: true }).textContent).toMatch(/^均衡：/);
    row.getByText('仅在您发起对话时回复；任务结果与已设提醒仍正常送达');

    await act(async () => {
      fireEvent.click(active);
    });
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: true }, undefined);
    expect(active.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      fireEvent.click(within(seg).getByRole('radio', { name: '仅响应对话' }));
    });
    expect(request).toHaveBeenCalledWith('PUT', '/proactive/settings', { companion_mode: false }, undefined);
    expect(active.getAttribute('aria-checked')).toBe('false');
  });
});
