import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CameraOverlayState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { CameraRoot } from '../../src/surfaces/desktop/CameraRoot';

// The camera overlay's ranges and default marks come from the settings schema, so a changed schema moves them with it.

const CHANGED: Record<string, { min: number; max: number; default: number }> = vi.hoisted(() => ({
  render_camera_yaw: { min: -90, max: 90, default: 10 },
  render_camera_pitch: { min: -25, max: 15, default: 5 },
  render_camera_zoom: { min: 0.5, max: 5, default: 1.5 },
  bust_camera_yaw: { min: -120, max: 120, default: -10 },
  bust_camera_pitch: { min: -35, max: 40, default: 2 },
  bust_camera_fov: { min: 10, max: 70, default: 40 },
  bust_head: { min: 0.3, max: 0.8, default: 0.5 },
  bust_size: { min: 0.25, max: 3, default: 1.5 },
  bust_rise: { min: 0.1, max: 0.9, default: 0.2 },
}));

vi.mock('../../../protocol/settings/settings.generated.mts', async (original) => {
  const real = await original<typeof import('../../../protocol/settings/settings.generated.mts')>();
  return { ...real, SETTINGS: real.SETTINGS.map((s) => (s.key in CHANGED ? { ...s, ...CHANGED[s.key] } : s)) };
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const FULL: CameraOverlayState = { area: { x: 76, y: 351, width: 248, height: 448 }, value: { yaw: 12, pitch: -4, zoom: 1.6 }, editing: true,
  closeup: false, framing: 'full' };
const BUST: CameraOverlayState = { ...FULL, value: { yaw: 12, pitch: -4, distance: 1, fov: 35, head: 0.62, size: 1, rise: 0.3, cover: false }, framing: 'bust' };

function show(state: CameraOverlayState) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: CameraOverlayState) => void = () => {};
  vi.spyOn(bridge.camera, 'onState').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<CameraRoot />);
  act(() => push(state));
  return bridge;
}

/** Each slider's min, max and default mark; its typed box takes the same range. */
const range = (name: string) => {
  const slider = screen.getByRole('slider', { name });
  const box = screen.getByRole('spinbutton', { name });
  expect([box.getAttribute('aria-valuemin'), box.getAttribute('aria-valuemax')]).toEqual([slider.getAttribute('min'), slider.getAttribute('max')]);
  return [slider.getAttribute('min'), slider.getAttribute('max'), slider.closest('[data-default]')?.getAttribute('data-default')].map(Number);
};

/** The pitch the view cube's top and bottom faces ask for. */
const cubeTilt = (bridge: ReturnType<typeof show>) => {
  const set = vi.spyOn(bridge.camera, 'set');
  fireEvent.click(screen.getByRole('button', { name: '镜头转到顶面' }));
  fireEvent.click(screen.getByRole('button', { name: '镜头转到底面' }));
  return set.mock.calls.map(([v]) => v.pitch);
};

describe('the camera overlay follows the settings schema', () => {
  it('全身: 水平角, 俯仰 and 远近 take their range and default from render_camera_*', () => {
    const bridge = show(FULL);
    expect(cubeTilt(bridge)).toEqual([15, -25]);
    expect(range('水平角')).toEqual([-90, 90, 10]);
    expect(range('俯仰')).toEqual([-25, 15, 5]);
    expect(range('远近')).toEqual([50, 500, 150]);
  });

  it('半身: every slider takes its range and default from bust_*', () => {
    const bridge = show(BUST);
    expect(cubeTilt(bridge)).toEqual([40, -35]);
    expect(range('水平角')).toEqual([-120, 120, -10]);
    expect(range('俯仰')).toEqual([-35, 40, 2]);
    expect(range('视场角')).toEqual([10, 70, 40]);
    expect(range('头部高度')).toEqual([30, 80, 50]);
    expect(range('缩放')).toEqual([25, 300, 150]);
    expect(range('抬高')).toEqual([10, 90, 20]);
  });
});
