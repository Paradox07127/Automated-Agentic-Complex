/** The ids a desktop page remembers of what it saw, put away or reported; its page stays up for the whole run. */
const KEEP_IDS = 64;

/** `ids` with `added` as the newest, the oldest past KEEP_IDS dropped. */
export function keepRecent<T>(ids: ReadonlySet<T>, ...added: T[]): ReadonlySet<T> {
  const next = new Set(ids);
  for (const id of added) {
    next.delete(id);
    next.add(id);
  }
  return next.size > KEEP_IDS ? new Set([...next].slice(-KEEP_IDS)) : next;
}
