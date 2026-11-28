/** The first `max` characters (code points) and `…` when there are more. */
export function ellipsize(s: string, max: number): string {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : s;
}
