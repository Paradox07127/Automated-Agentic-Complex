import type { ShelfProps } from '../../src/pages/mmd/Shelf';

/** The props the page gave the list last. */
export const shelf = { props: undefined as unknown as ShelfProps };

/** Stands in for the list beside the dance page, which has tests of its own: only what the page draws in it, the first dance's offsets open. */
export function Shelf(p: ShelfProps) {
  shelf.props = p;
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
