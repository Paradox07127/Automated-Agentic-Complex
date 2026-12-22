import { useContext } from 'react';
import { DecoLayer } from '../ui/game';
import { HeaderSlotContext } from './headerSlot';

/** The window's edge ornaments inside a page that has a ground of its own: rendered right after that ground, in a root with `isolation: isolate`,
 *  they lie on it and under all the page's content. A page without a ground takes the ones the shell lays under it. */
export function EdgeDeco() {
  const deco = useContext(HeaderSlotContext)?.deco;
  return deco ? <DecoLayer {...deco} /> : null;
}
