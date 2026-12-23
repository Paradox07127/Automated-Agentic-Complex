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

it('counts only the approvals her bubble does not show', async () => {
  const h = mount();
  await h.push.presence({ pending: { approvals: [{ id: 'a1' }, { id: 'a2' }] } });
  await h.push.cards({ id: 'a1', kind: 'approval', at: 1, item: { id: 'a1' } } as never);
  screen.getByRole('button', { name: '待批准 1 项' });
});

it('lights the eye for a moment when she reads the screen once', async () => {
  const h = mount();
  await h.push.presence({});
  await h.push.cards({ id: 'look-1', kind: 'notice', variant: 'look', at: 1, title: '看了一眼屏幕' } as never);
  screen.getByRole('img', { name: '观察桌面' });
});

it('shows while the screen is shared with her, and when that waits for the user', async () => {
  const h = mount();
  await h.push.presence({});
  const live = { on: true, scope: 'desktop', phase: 'sharing', receiving: true, pending: 0, fps: 30, video: true, ended: null, voice: false } as const;
  await h.push.state(state({ live }));
  screen.getByRole('button', { name: '所有屏幕 │ 正在协作' });
  await h.push.state(state({ live: { ...live, pending: 1 } }));
  screen.getByText('等待确认');
});
