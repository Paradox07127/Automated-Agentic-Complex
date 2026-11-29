import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { WireBlacklist } from '../domain/wire';
import { usePlugins } from '../shell/plugins';

/** The one cache entry for `GET /blacklist`: the observe page's exclusions and the settings page's lists read it. */
export const BLACKLIST_KEY = ['blacklist'] as const;

// A copy: the fake bridge hands back the one list it mutates, which would compare equal to the cached one.
export const readBlacklist = async () => structuredClone(await get<WireBlacklist>('/blacklist'));

export function useBlacklist<T = WireBlacklist>(opts: Omit<UseQueryOptions<WireBlacklist, Error, T, typeof BLACKLIST_KEY>, 'queryKey' | 'queryFn'> = {}) {
  const on = usePlugins().screen_awareness;
  return useQuery({ ...opts, queryKey: BLACKLIST_KEY, queryFn: readBlacklist, enabled: on && (opts.enabled ?? true) });
}
