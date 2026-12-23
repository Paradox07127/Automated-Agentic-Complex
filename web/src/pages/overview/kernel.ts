import { useRuntimePublic } from '../../data/runtime';
import type { WireRuntimePublic } from '../../domain';
import { usePlugins } from '../../shell/plugins';

/** `GET /character/runtime` under the shared runtime entry, read only while a kernel plug-in that owns it runs. */
export function useKernelRead<T>(select: (r: WireRuntimePublic) => T) {
  const plugins = usePlugins();
  return useRuntimePublic({ select, enabled: plugins.light_ai || plugins.harness_bridge });
}
