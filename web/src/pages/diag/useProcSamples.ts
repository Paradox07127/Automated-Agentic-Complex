import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import type { ProcessReading, UsagePartId } from '../../bridge/protocol';
import type { Load } from '../../features/usage/load';

/** One reading: CPU (share of the machine, %) and memory (MB) per process. */
export interface ProcSample {
  at: number;
  cpu: Partial<Record<UsagePartId, number | null>>;
  mem: Partial<Record<UsagePartId, number | null>>;
}

const KEEP_MS = 30 * 60_000;

/** The process readings of the last 30 minutes: the shell's from before the page opened, then one per `load`; `base` is the page
 *  clock at mount, so the times line up with the page's other data. Nothing is kept unless `on`. */
export function useProcSamples(load: Load | null | undefined, base: number, on: boolean): ProcSample[] {
  const [samples, setSamples] = useState<ProcSample[]>([]);
  const t0 = useRef(Date.now());
  useEffect(() => {
    if (!on) return;
    void getBridge().supervisor.state().then((kept) => {
      const past = new Map<number, ProcSample>();
      for (const [k, rows] of Object.entries(kept) as [UsagePartId, ProcessReading[]][])
        for (const h of rows) {
          if (h.at >= t0.current) continue;
          const p = past.get(h.at) ?? { at: base + h.at - t0.current, cpu: {}, mem: {} };
          p.cpu[k] = h.cpuPercent;
          p.mem[k] = h.memoryMB;
          past.set(h.at, p);
        }
      setSamples((x) => [...[...past.values()].sort((a, b) => a.at - b.at), ...x]);
    });
  }, [base, on]);
  useEffect(() => {
    if (!on || !load) return;
    const at = base + Math.max(0, Date.now() - t0.current);
    const s: ProcSample = { at, cpu: {}, mem: {} };
    for (const { id, cpuPercent, memoryBytes } of load.members) {
      s.mem[id] = (s.mem[id] ?? 0) + memoryBytes / 2 ** 20;
      if (cpuPercent != null) s.cpu[id] = (s.cpu[id] ?? 0) + cpuPercent;
    }
    setSamples((x) => [...x.filter((p) => p.at > at - KEEP_MS && p.at < at), s]);
  }, [load, base, on]);

  return samples;
}
