import { useQuery } from '@tanstack/react-query';
import { getBridge } from '../bridge';

/** The one cache entry for the character roster (`character.list`). */
export const ROSTER_KEY = ['character', 'list'] as const;

export const readRoster = () => getBridge().character.list();

/** Each reader says when the roster may be read. */
export function useRoster(enabled: boolean) {
  return useQuery({ queryKey: ROSTER_KEY, queryFn: readRoster, enabled });
}
