/** A table over `ids` whose values `read` gives on each lookup, so a module-level table reads in the display language. */
export function labelTable<K extends string, V>(ids: readonly K[], read: (id: K) => V): Record<K, V> {
  const table = Object.create(null) as Record<K, V>;
  for (const id of ids) Object.defineProperty(table, id, { get: () => read(id), enumerable: true });
  return table;
}
