import { NOW } from '../../mock/fixtures';
import type { ProcessReading, SystemUsage } from '../protocol';

const GB = 1024 ** 3;
let reads = 0;

/** supervisor.usage of a 10-core machine read every 2 s: a third busy, the renderer a fifth of the CPU and most of the GPU.
 *  `board`: the settings mockup's readings, the GPU 78 % busy and 46 % of the memory in use. */
export function fakeUsage(board = false): SystemUsage {
  const n = ++reads, wave = Math.sin(n / 3) * 0.04;
  const span = 20e9 * n;
  const ids = { shell: 4241, agentd: 4242, avatar: 4343, voice: 4545, voiceText: 4544 };
  const part = (id: keyof typeof ids, cpu: number, memory: number, gpu: number | null, vram: number | null) =>
    ({ id, pid: ids[id], rootPid: ids[id], parentPid: id === 'shell' ? 1 : ids.shell, name: id, cpuPercent: cpu * 100, memoryBytes: memory, gpuPercent: gpu, gpuMemoryBytes: vram });
  return {
    atNs: 2e9 * n, cpuBusyNs: span * (0.33 + wave), cpuTotalNs: span, memoryTotalBytes: 32 * GB, memoryUsedBytes: (board ? 14.72 : 19.4) * GB,
    gpu: { appPercent: 39, busyPercent: board ? 78 : 46 + wave * 100, memoryTotalBytes: 8 * GB, memoryUsedBytes: 3.1 * GB },
    parts: [part('shell', 0.03, 0.62 * GB, 2, 0.21 * GB), part('agentd', 0.02, 0.17 * GB, null, null), part('avatar', 0.2 + wave, 1.21 * GB, 34, 1.3 * GB),
      part('voice', 0.01, 1.46 * GB, 3, 0.62 * GB), part('voiceText', 0.004, 0.15 * GB, null, null)],
  };
}

/** The shell's last 30 minutes of readings, one every 10 s, around `cpu` and `mem` and ending at the demo clock. */
export function fakeHistory(cpu: number, mem: number): ProcessReading[] {
  return Array.from({ length: 180 }, (_, i) => ({
    at: NOW - (179 - i) * 10_000,
    cpuPercent: Math.round(cpu * (1 + Math.sin(i / 7) * 0.2) * 10) / 10,
    memoryMB: Math.round(mem * (1 + Math.sin(i / 23) * 0.02)),
  }));
}
