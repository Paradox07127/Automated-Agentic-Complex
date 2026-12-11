/**
 * Frozen screenshot mode: `still=1` in the search or hash query, or the shell's `html.still`.
 * The shell sets `html.still` in an effect, after its children's first effects ran; the URL already says it on the first frame.
 */
export function isStill(): boolean {
  if (typeof window === 'undefined') return true;
  const hash = window.location.hash;
  const i = hash.indexOf('?');
  const q = new URLSearchParams(i < 0 ? window.location.search : hash.slice(i + 1));
  return q.get('still') === '1' || document.documentElement.classList.contains('still');
}
