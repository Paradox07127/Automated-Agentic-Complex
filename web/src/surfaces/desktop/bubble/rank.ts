/** What the bubble shows and the rank each other entry waited at. */
export interface Shown {
  pick: string | null;
  waited: Map<string, number>;
}

/** Of `queue` (key and rank, lower rank first), what shows stays until it goes, unless something ranked above it arrives
 *  (or rises above the rank it waited at). */
export function pickShown(queue: readonly [string, number][], showing: string | null, waited: ReadonlyMap<string, number>): Shown {
  const held = queue.find(([k]) => k === showing);
  const jump = held != null && queue.some(([k, r]) => r < held[1] && r < (waited.get(k) ?? Infinity));
  const pick = (held && !jump ? held : queue[0])?.[0] ?? null;
  return { pick, waited: new Map(queue.filter(([k]) => k !== pick)) };
}
