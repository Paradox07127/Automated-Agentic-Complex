export function importGraph(root: string): Map<string, Set<string>>;
/** Each load-time cycle's files, sorted, relative to root. */
export function cycles(root: string): string[][];
