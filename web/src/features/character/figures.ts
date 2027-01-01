import { useQuery } from '@tanstack/react-query';
import { get } from '../../bridge/agentd';

/** A motion's flat figure: its parts back to front, each its kind and its points x, y, x, y… in thousandths of her height, y up. */
export type Figure = [kind: 'arm' | 'leg' | 'trunk' | 'head', ...at: number[]][];

const NONE: Record<string, Figure> = {};

/** The figures of `character`'s motions by action id, or by its first clip for one no action holds; none until they are drawn. */
export function useFigures(character: string): Record<string, Figure> {
  return useQuery({
    queryKey: ['character', 'motions', character, 'figures'],
    queryFn: () => get<{ figures: Record<string, Figure> }>(`/characters/${character}/motion-figures`),
    enabled: character !== '',
  }).data?.figures ?? NONE;
}
