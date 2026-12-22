import { act, cleanup, render } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AvatarStats } from '../../src/bridge/avatar';
import { createFakeBridge } from '../../src/bridge/fake';
import { fakeUsage } from '../../src/bridge/fake/processHistory';
import type { SystemUsage } from '../../src/bridge/protocol';
import { UsagePanel } from '../../src/features/usage/ComponentsLoad';
import { load } from '../../src/features/usage/load';
import { LoadStrip } from '../../src/pages/settings/LoadStrip';
import { RenderLoad } from '../../src/pages/settings/groups/RenderLoad';
import { stubMatchMedia } from './mediaStub';

// The live load readouts of 设置 and 诊断 left open: a new reading that shows the same draws nothing.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const MB = 1024 ** 2;

function counted(node: React.ReactNode) {
  let renders = 0;
  render(<Profiler id="load" onRender={() => void (renders += 1)}>{node}</Profiler>);
  return () => renders;
}

describe('load readouts', () => {
  it('LoadStrip: readings that round to the same percent do not draw the strip again', async () => {
    vi.useFakeTimers();
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const base = fakeUsage();
    let n = 0;
    vi.spyOn(bridge.supervisor, 'usage').mockImplementation(async (): Promise<SystemUsage> => {
      n += 1;
      return { ...base, memoryUsedBytes: base.memoryUsedBytes + n * MB, gpu: { ...base.gpu!, busyPercent: 46 + n / 10 } };
    });
    const renders = counted(<LoadStrip />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = renders();
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(n).toBeGreaterThanOrEqual(3);
    expect(renders()).toBe(first);
  });

  it('UsagePanel: bar segments are drawn to a tenth of a percent, so a reading that moves a share a little keeps them', () => {
    const u = fakeUsage();
    const view = (wave: number): SystemUsage => ({ ...u, parts: u.parts.map((p) => ({ ...p, memoryBytes: p.memoryBytes + wave * MB })) });
    const before = view(0);
    const { container, rerender } = render(<UsagePanel view={load(null, before)} />);
    const widths = () => [...container.querySelectorAll<HTMLElement>('i[data-part]')].filter((i) => i.style.width).map((i) => i.style.width);
    const first = widths();
    expect(first.length).toBeGreaterThan(0);
    for (const w of first) expect(w).toMatch(/^\d+(\.\d)?%$/);
    rerender(<UsagePanel view={load(null, view(1))} />);
    expect(widths()).toEqual(first);
  });

  it('RenderLoad: a frame rate and GPU time that read the same do not draw the row again', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    let push: (s: AvatarStats) => void = () => {};
    vi.spyOn(bridge.avatar, 'onStats').mockImplementation((cb) => ((push = cb), () => {}));
    const renders = counted(<RenderLoad cap={60} reloading={false} />);
    await act(async () => {});
    act(() => push({ fps: 59.8, frameMs: 16.7, cpuPercent: 18, gpuMs: 4.31, gpuLoad: null }));
    // React may draw once more for the first equal value before it bails out: count from the second reading.
    act(() => push({ fps: 60.2, frameMs: 16.7, cpuPercent: 18, gpuMs: 4.29, gpuLoad: null }));
    const first = renders();
    for (const [fps, gpuMs] of [[60.1, 4.33], [59.6, 4.26], [60.4, 4.34]] as const) act(() => push({ fps, frameMs: 16.7, cpuPercent: 18, gpuMs, gpuLoad: null }));
    expect(renders()).toBe(first);
    act(() => push({ fps: 60, frameMs: 16.7, cpuPercent: 18, gpuMs: 5.1, gpuLoad: null }));
    expect(renders()).toBe(first + 1);
  });
});
