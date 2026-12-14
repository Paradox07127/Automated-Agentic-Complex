import { describe, expect, it } from 'vitest';
import type { SystemUsage } from '../../src/bridge/protocol';
import { bytesText, load, percentText } from '../../src/features/usage/load';

const GB = 1024 ** 3;
const part = (id: SystemUsage['parts'][number]['id'], cpuNs: number, memoryBytes: number, gpuPercent: number | null = null,
  gpuMemoryBytes: number | null = null) => ({ id, pid: 1, parentPid: 0, rootPid: 1, name: id, cpuPercent: cpuNs / 16e9 * 100, memoryBytes, gpuPercent, gpuMemoryBytes });

/** 8 cores over 2 s: 16 s of CPU time in all. */
const before: SystemUsage = {
  atNs: 0, cpuBusyNs: 100e9, cpuTotalNs: 1000e9, memoryTotalBytes: 32 * GB, memoryUsedBytes: 16 * GB,
  gpu: { appPercent: null, busyPercent: 10, memoryTotalBytes: 8 * GB, memoryUsedBytes: 2 * GB },
  parts: [part('shell', 10e9, GB), part('avatar', 50e9, 2 * GB), part('voice', 1e9, GB), part('voiceText', 1e9, GB)],
};
const now: SystemUsage = {
  ...before, atNs: 2e9, cpuBusyNs: 108e9, cpuTotalNs: 1016e9,
  gpu: { appPercent: null, busyPercent: 40, memoryTotalBytes: 8 * GB, memoryUsedBytes: 4 * GB },
  parts: [part('shell', 1e9, GB, 5, GB / 2), part('avatar', 4e9, 2 * GB, 30, 2 * GB), part('voice', 0, GB, 0, 0), part('voiceText', 1e9, GB, 0, 0)],
};

describe('the components page\'s load bars', () => {
  it('take CPU load and each part\'s share from the change between two readings', () => {
    const cpu = load(before, now).cpu!;
    expect(cpu.used).toBeCloseTo(0.5);
    expect(cpu.parts).toEqual([
      { part: 'avatar', share: 4 / 16 }, { part: 'shell', share: 1 / 16 }, { part: 'voice', share: 1 / 16 },
    ]);
    expect(cpu.others).toBeCloseTo(0.5 - 6 / 16);
    expect(load(null, now).cpu).toBeNull();
  });

  it('put a feature\'s processes in one part: the voice engine with its text front end', () => {
    const uses = load(before, now).uses;
    expect(uses.map((u) => u.part)).toEqual(['avatar', 'shell', 'voice']);
    expect(uses.find((u) => u.part === 'voice')).toMatchObject({ memoryBytes: 2 * GB, cpuPercent: 100 / 16 });
  });

  it('split memory, GPU and GPU memory by what each part holds of the whole', () => {
    const l = load(before, now);
    expect(l.memory).toMatchObject({ used: 0.5, others: 0.5 - 5 / 32, bytes: { used: 16 * GB, total: 32 * GB } });
    expect(l.gpu).toMatchObject({ used: 0.4, split: true, parts: [{ part: 'avatar', share: 0.3 }, { part: 'shell', share: 0.05 }] });
    expect(l.gpu!.others).toBeCloseTo(0.05);
    expect(l.gpuMemory).toMatchObject({ used: 0.5, others: 0.5 - 2.5 / 8 });
  });

  it('scale the parts down together when a late reading adds them up past the whole', () => {
    const over = load(before, { ...now, gpu: { ...now.gpu!, busyPercent: 20 } }).gpu!;
    expect(over.parts.map((p) => p.share)).toEqual([20 * (30 / 35) / 100, 20 * (5 / 35) / 100].map((x) => expect.closeTo(x)));
    expect(over.others).toBe(0);
    const view = load(before, { ...now, gpu: { ...now.gpu!, busyPercent: 20, appPercent: 35 } });
    expect(view.uses.find((p) => p.part === 'avatar')?.gpuPercent).toBe(30);
    expect(view.total).toEqual({ cpuPercent: 37.5, memoryBytes: 5 * GB, gpuPercent: 35, gpuMemoryBytes: 2.5 * GB });
    expect(view.cores).toBe(8);
  });

  it('leave GPU memory undivided where no process has a count, and the GPU out where its load is unread', () => {
    const mac: SystemUsage = { ...now, gpu: { appPercent: null, busyPercent: null, memoryTotalBytes: 24 * GB, memoryUsedBytes: 3 * GB },
      parts: now.parts.map((p) => ({ ...p, gpuPercent: null, gpuMemoryBytes: null })) };
    const l = load(before, mac);
    expect(l.gpu).toBeNull();
    expect(l.gpuMemory).toMatchObject({ used: 0.125, split: false, parts: [], others: 0.125 });
    expect(l.uses.every((u) => u.gpuMemoryBytes === null && u.gpuPercent === null)).toBe(true);
    expect(load(before, { ...now, gpu: { appPercent: null, busyPercent: 5, memoryTotalBytes: null, memoryUsedBytes: null } }).gpuMemory).toBeNull();
  });

  it('a part missing from the reading before counts no CPU yet', () => {
    const started = load(before, { ...now, parts: now.parts.map((p) => p.id === 'avatar' ? { ...p, cpuPercent: null } : p) }).cpu!;
    expect(started.parts.map((p) => p.part)).toEqual(['shell', 'voice']);
  });

  it('write sizes and shares', () => {
    expect(bytesText(1.25 * GB)).toBe('1.3 GB');
    expect(bytesText(300 * 1024 ** 2)).toBe('300 MB');
    expect(percentText(0.001)).toBe('<1%');
    expect(percentText(0)).toBe('0%');
    expect(percentText(0.374)).toBe('37%');
  });
});
