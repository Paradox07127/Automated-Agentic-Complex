import { useRuntimePublic } from '../../data/runtime';
import type { WireRuntimePublic } from '../../domain';
import { usePlugins } from '../../shell/plugins';

/** `GET /character/runtime` under the shared runtime entry, read only while a kernel plug-in that owns it runs.
 *  `demo` reaches the fake bridge's mock only. */
export function useKernelRead<T>(demo: string | null, select: (r: WireRuntimePublic) => T) {
  const plugins = usePlugins();
  const d = !window.agenticComplex && demo ? demo : null;
  return useRuntimePublic({ demo: d, select, enabled: plugins.light_ai || plugins.harness_bridge });
}
