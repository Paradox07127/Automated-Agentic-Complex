import type { GuideOps } from '../protocol';
import { TOURS } from '../../guide/tours';

/** The `guide` ops over a list in memory. Every tour starts seen, so pages open without one; `guide=new` in the URL starts with none seen. */
export function createFakeGuide(query: () => URLSearchParams): GuideOps {
  let seen: string[] = query().get('guide') === 'new' ? [] : TOURS.map((t) => t.id);
  return {
    state: async () => ({ seen: [...seen] }),
    mark: async (id) => {
      if (!seen.includes(id)) seen = [...seen, id];
      return { seen: [...seen] };
    },
    reset: async () => {
      seen = [];
      return { seen: [] };
    },
  };
}
