import { pageQuery } from './pageQuery';

/**
 * Frozen screenshot mode: `still=1` in the search or hash query, or the shell's `html.still`.
 * The shell sets `html.still` in an effect, after its children's first effects ran; the URL already says it on the first frame.
 */
export function isStill(): boolean {
  return pageQuery().get('still') === '1' || document.documentElement.classList.contains('still');
}
