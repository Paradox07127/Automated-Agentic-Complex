/** Fixture row by id; throws so a renamed fixture fails loudly in demos and tests. */
export function pick<T extends { id: string }>(list: readonly T[], id: string): T {
  const row = list.find((x) => x.id === id);
  if (!row) throw new Error(`fixture ${id} not found`);
  return row;
}
