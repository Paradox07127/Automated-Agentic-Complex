import { useQuery, type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';

const KEY = ['guide', 'seen'] as const;

/** Whether the user has seen or skipped page tour `id`; undefined until read. */
export const useTourSeen = (id: string): boolean | undefined =>
  useQuery({ queryKey: KEY, queryFn: () => getBridge().guide.state() }).data?.seen.includes(id);

/** Marks tour `id` seen, for a page that already read the list too. */
export async function markTour(client: QueryClient, id: string): Promise<void> {
  client.setQueryData(KEY, await getBridge().guide.mark(id));
}
