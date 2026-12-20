// 组件's load bars: two supervisor.usage readings as the machine's CPU, memory, GPU and GPU memory, each split into the
// app's parts and everything else.
import type { SystemUsage, UsagePartId } from '../../bridge/protocol';

/** The parts a bar shows, in bar order: the processes of one feature go together. */
const PARTS = ['avatar', 'agentd', 'shell', 'voice', 'motion', 'mocap', 'llm'] as const;
type Part = (typeof PARTS)[number];

const PART_OF: Readonly<Record<UsagePartId, Part>> = {
  shell: 'shell', agentd: 'agentd', avatar: 'avatar', voice: 'voice', voiceText: 'voice', tts: 'voice', tts_api: 'voice', tts_openai: 'voice', tts_breeze: 'voice',
  motion: 'motion', mocap: 'mocap', llm: 'llm',
};

/** One bar as shares of its whole, 0-1: each part's, then the rest of what is in use. `split` is false where the system
 *  counts no part's share, and `used` then stands undivided. */
export interface Bar {
  used: number;
  parts: { part: Part; share: number }[];
  others: number;
  split: boolean;
  /** Bytes in use and in all, for a memory bar. */
  bytes?: { used: number; total: number };
}

/** One part's own use: CPU and GPU as a share of the whole machine in percent, null until two readings or where unread. */
export interface PartUse {
  part: Part;
  cpuPercent: number | null;
  memoryBytes: number;
  gpuPercent: number | null;
  gpuMemoryBytes: number | null;
}

export interface Load {
  /** Null until two readings. */
  cpu: Bar | null;
  memory: Bar;
  /** Null where the GPU's load cannot be read. */
  gpu: Bar | null;
  gpuMemory: Bar | null;
  uses: PartUse[];
  members: (SystemUsage['parts'][number] & { part: Part })[];
  total: Omit<PartUse, 'part'>;
  cores: number;
}

const clamp = (x: number) => Math.min(1, Math.max(0, x));

/** For drawing only. The parts' shares scaled down together when they add up past `used`, as two readings taken apart in time can. */
function bar(used: number, shares: Map<Part, number>, split: boolean, bytes?: Bar['bytes']): Bar {
  const u = clamp(used);
  const sum = [...shares.values()].reduce((a, b) => a + b, 0);
  const scale = sum > u && sum > 0 ? u / sum : 1;
  const parts = PARTS.filter((p) => (shares.get(p) ?? 0) > 0).map((part) => ({ part, share: shares.get(part)! * scale }));
  const ours = parts.reduce((a, p) => a + p.share, 0);
  return { used: u, parts, others: split ? Math.max(0, u - ours) : u, split, ...(bytes ? { bytes } : {}) };
}

function add(into: Map<Part, number>, part: Part, value: number) {
  into.set(part, (into.get(part) ?? 0) + value);
}

/** `now` against the reading before it (null for the first). */
export function load(before: SystemUsage | null, now: SystemUsage): Load {
  const present = PARTS.filter((p) => now.parts.some((x) => PART_OF[x.id] === p));
  const span = before ? now.cpuTotalNs - before.cpuTotalNs : 0;
  const cpuOf = new Map<Part, number>(), memOf = new Map<Part, number>(), gpuOf = new Map<Part, number>(), vramOf = new Map<Part, number>();
  const gpuRead = new Set<Part>(), vramRead = new Set<Part>();
  for (const x of now.parts) {
    const part = PART_OF[x.id];
    add(memOf, part, x.memoryBytes);
    if (x.cpuPercent !== null) add(cpuOf, part, x.cpuPercent / 100);
    if (x.gpuPercent !== null) {
      add(gpuOf, part, x.gpuPercent / 100);
      gpuRead.add(part);
    }
    if (x.gpuMemoryBytes !== null) {
      add(vramOf, part, x.gpuMemoryBytes);
      vramRead.add(part);
    }
  }
  const scaled = (m: Map<Part, number>, total: number) => new Map([...m].map(([p, v]) => [p, v / total]));

  const cpu = before && span > 0 ? bar((now.cpuBusyNs - before.cpuBusyNs) / span, cpuOf, true) : null;
  const memory = bar(now.memoryUsedBytes / now.memoryTotalBytes, scaled(memOf, now.memoryTotalBytes), true,
    { used: now.memoryUsedBytes, total: now.memoryTotalBytes });
  const g = now.gpu;
  const gpu = g && g.busyPercent !== null ? bar(g.busyPercent / 100, gpuOf, gpuRead.size > 0) : null;
  const gpuMemory = g && g.memoryTotalBytes && g.memoryUsedBytes !== null
    ? bar(g.memoryUsedBytes / g.memoryTotalBytes, scaled(vramOf, g.memoryTotalBytes), vramRead.size > 0, { used: g.memoryUsedBytes, total: g.memoryTotalBytes })
    : null;
  const uses = present.map((part) => ({
    part,
    cpuPercent: cpuOf.has(part) ? cpuOf.get(part)! * 100 : null,
    memoryBytes: memOf.get(part) ?? 0,
    gpuPercent: gpuRead.has(part) ? gpuOf.get(part)! * 100 : null,
    gpuMemoryBytes: vramRead.has(part) ? vramOf.get(part)! : null,
  }));
  const members = now.parts.map((x) => ({ ...x, part: PART_OF[x.id] }));
  const sum = (values: Map<Part, number>) => [...values.values()].reduce((a, b) => a + b, 0);
  const total = {
    cpuPercent: cpuOf.size ? sum(cpuOf) * 100 : null,
    memoryBytes: sum(memOf),
    gpuPercent: g?.appPercent ?? null,
    gpuMemoryBytes: vramOf.size ? sum(vramOf) : null,
  };
  const elapsed = before ? now.atNs - before.atNs : 0;
  const cores = elapsed > 0 && span > 0 ? Math.max(1, Math.round(span / elapsed)) : 1;
  return { cpu, memory, gpu, gpuMemory, uses, members, total, cores };
}

/** Bytes as GB with one decimal from 1 GB, else whole MB. */
export function bytesText(n: number): string {
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}

/** A share 0-1 as a whole percent, `<1%` for a share that is there but rounds to none. */
export function percentText(share: number): string {
  return share > 0 && share < 0.005 ? '<1%' : `${Math.round(share * 100)}%`;
}


/** Keep small CPU shares visible even on machines with many cores. */
export function usageText(percent: number | null): string {
  if (percent === null) return '—';
  if (percent > 0 && percent < 0.005) return '<0.01%';
  return `${Number(percent.toFixed(2))}%`;
}
