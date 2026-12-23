import { pageQuery } from './pageQuery';

/** Screenshot mode, `still=1` in the search or hash query: clocks and countdowns stand. Motion rests through `data-reduce-motion`. */
export const isStill = (): boolean => pageQuery().get('still') === '1';
