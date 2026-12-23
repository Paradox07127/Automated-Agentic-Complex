import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { desktopHarness, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

function mount() {
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
  return h;
}
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

it('offers to restart agentd while it is away', async () => {
  const h = mount();
  const restart = vi.spyOn(h.bridge.supervisor, 'restart').mockResolvedValue();
  await h.push.presence({ offline: true });
  await press('未接入');
  expect(restart).toHaveBeenCalledWith('agentd');
});

it('marks an approval that waits and opens it', async () => {
  const h = mount();
  const action = vi.spyOn(h.bridge.desktop, 'action').mockResolvedValue();
  await h.push.presence({ pending: { approvals: [{ id: 'a1' }] } });
  await press('待批准 1 项');
  expect(action).toHaveBeenCalledWith('openStack');
});

it('shows while she records and while she watches the desktop', async () => {
  const h = mount();
  await h.push.presence({ observation: { paused: false, active: true } });
  await h.push.cards({ id: 'voice-hint', kind: 'notice', variant: 'voice', at: 1, phase: 'listening', title: '正在录音' });
  screen.getByRole('img', { name: '录音中' });
  screen.getByRole('img', { name: '观察桌面' });
});

it('ends 免打扰 on a click', async () => {
  const h = mount();
  const put = vi.spyOn(h.bridge.agentd, 'request');
  await h.push.presence({});
  await h.push.state(state({ quietUntil: Date.now() + 3_600_000 }));
  await press('免打扰中');
  expect(put).toHaveBeenCalledWith('PUT', '/observation/quiet', { until: null }, undefined);
});
