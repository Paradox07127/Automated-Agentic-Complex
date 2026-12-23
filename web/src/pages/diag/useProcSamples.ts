import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import type { ProcessReading } from '../../bridge/protocol';
import type { Load } from '../../features/usage/load';
import { demo as slot } from './demoSlot';
import type { ProcKey } from './status';

/** One reading: CPU (share of the machine, %) and memory (MB) per process. */
export interface ProcSample {
  at: number;
  cpu: Partial<Record<ProcKey, number | null>>;
  mem: Partial<Record<ProcKey, number | null>>;
}

const KEEP_MS = 30 * 60_000;

/** The process readings of the last 30 minutes: the shell's from before the page opened, then one per `load`; `base` is the page
 *  clock at mount, so the times line up with the page's other data. */
export function useProcSamples(load: Load | null | undefined, base: number, seed: readonly ProcSample[]): ProcSample[] {
  const [samples, setSamples] = useState<ProcSample[]>(() => [...seed]);
  const t0 = useRef(Date.now());
  const seeded = seed.length > 0;
  useEffect(() => {
    if (seeded) return;
    void getBridge().supervisor.state().then((kept) => {
      const past = new Map<number, ProcSample>();
      for (const [k, rows] of Object.entries(kept) as [ProcKey, ProcessReading[]][])
        for (const h of rows) {
          if (h.at >= t0.current) continue;
          const p = past.get(h.at) ?? { at: base + h.at - t0.current, cpu: {}, mem: {} };
          p.cpu[k] = h.cpuPercent;
          p.mem[k] = h.memoryMB;
          past.set(h.at, p);
        }
      setSamples((x) => [...[...past.values()].sort((a, b) => a.at - b.at), ...x]);
    });
  }, [seeded, base]);
  useEffect(() => {
    if (!load) return;
    const at = base + Math.max(0, Date.now() - t0.current);
    const s: ProcSample = { at, cpu: {}, mem: {} };
    for (const { id, cpuPercent, memoryBytes } of load.members) {
      if (id === 'shell') continue;
      s.mem[id] = (s.mem[id] ?? 0) + memoryBytes / 2 ** 20;
      if (cpuPercent != null) s.cpu[id] = (s.cpu[id] ?? 0) + cpuPercent;
    }
    setSamples((x) => [...x.filter((p) => p.at > at - KEEP_MS && p.at < at), s]);
  }, [load, base]);

  return samples;
}

/** The `full` demo's process curves are named by their row. */
const SEED_KEY: Readonly<Record<string, ProcKey>> = { 后台服务: 'agentd', 角色: 'avatar' };

export function seedOf(full: boolean): ProcSample[] {
  const h = full ? slot.full?.procHistory : undefined;
  if (!h) return [];
  const first = h.cpu[0]?.pts ?? [];
  return first.map(([at], i) => {
    const pick = (list: typeof h.cpu) => Object.fromEntries(list.filter((s) => SEED_KEY[s.label]).map((s) => [SEED_KEY[s.label], s.pts[i]?.[1] ?? null]));
    return { at, cpu: pick(h.cpu), mem: pick(h.mem) };
  });
}
