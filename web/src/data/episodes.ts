import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { EpisodesResponse } from '../bridge/agentd-routes.generated';
import type { WireEpisodeDay } from '../domain/wire';

/** The cache entries for `GET /episodes?date=`, one per day: observe, pipeline and the memory page's 出处 read them. */
export const EPISODES_KEY = ['episodes'] as const;

const episodesKey = (date: string) => [...EPISODES_KEY, date] as const;

export const readEpisodes = (date: string) => get<EpisodesResponse>(`/episodes?date=${date}`);

export function useEpisodes<T = WireEpisodeDay>(date: string, opts: Omit<UseQueryOptions<WireEpisodeDay, Error, T, ReturnType<typeof episodesKey>>, 'queryKey' | 'queryFn'> = {}) {
  return useQuery({ ...opts, queryKey: episodesKey(date), queryFn: () => readEpisodes(date) });
}
