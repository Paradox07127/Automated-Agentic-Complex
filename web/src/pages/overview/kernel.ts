import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';
import { runtimeKey } from '../../data/runtime';
import { composeHealth, fromRuntimePublic, type Health, type WireRuntimePublic } from '../../domain';
import { usePlugins } from '../../shell/plugins';
import type { OverviewSnapshot } from './load';

/** `GET /character/runtime` under the shared runtime entry, read only while a kernel plug-in that owns it runs.
 *  `demo` reaches the fake bridge's mock only. */
export function useKernelRead<T>(demo: string | null, select: (r: WireRuntimePublic) => T) {
  const plugins = usePlugins();
  const d = !window.agenticComplex && demo ? demo : null;
  return useQuery({
    queryKey: runtimeKey(d),
    queryFn: () => get<WireRuntimePublic>(`/character/runtime${d ? `?demo=${d}` : ''}`),
    select,
    staleTime: 30_000,
    enabled: plugins.light_ai || plugins.harness_bridge,
  });
}

export interface OverviewRuntime {
  kernel: OverviewSnapshot['kernel'];
  runtime: Health['runtime'];
}

function kernelOf(w: WireRuntimePublic): OverviewSnapshot['kernel'] {
  const k = fromRuntimePublic(w);
  const runtime = k.runtimes.find((r) => r.id === k.selected);
  if (!runtime) return null;
  const alternative = runtime.authenticated === false ? (k.runtimes.find((r) => r.id !== runtime.id && r.authenticated) ?? null) : null;
  return { runtime, alternative };
}

/** Maps the shared `/character/runtime` read (data/runtime.ts) to the overview's kernel and health halves. */
export const runtimeOf = (w: WireRuntimePublic): OverviewRuntime => ({ kernel: kernelOf(w), runtime: composeHealth('connected', w, null, null).runtime });

/** Health shows only when both the diag read and the kernel read answered. */
export function withRuntime(s: OverviewSnapshot, r: OverviewRuntime | undefined): OverviewSnapshot {
  return { ...s, health: s.health && r ? { ...s.health, runtime: r.runtime } : null, kernel: r?.kernel ?? null };
}
