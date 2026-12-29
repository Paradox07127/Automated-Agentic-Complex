import { useImperativeHandle } from 'react';
import { vi } from 'vitest';
import type { DancesPlay } from '../../../protocol/ui-bridge/dances.mts';
import type { ShelfProps } from '../../src/pages/mmd/Shelf';

/** The props the page gave the list last. */
export const shelf = { props: undefined as unknown as ShelfProps, find: vi.fn(), changed: vi.fn(), playOf: vi.fn((): DancesPlay | null => null) };

/** Stands in for the list beside the dance page, which has tests of its own: only what the page draws in it, the first dance's offsets open. */
export function Shelf(p: ShelfProps) {
  shelf.props = p;
  useImperativeHandle(p.ref, () => ({ find: shelf.find, changed: shelf.changed, playOf: shelf.playOf }));
  const first = p.entries?.[0];
  return (
    <>
      {p.importKey}
      {p.status}
      {p.entries?.map((e) => <div key={e.id} data-dance={e.id} />)}
      {first && p.offsets(first)}
      {first && <button type="button" onClick={() => p.onMedia(first)}>更换配套文件</button>}
    </>
  );
}
