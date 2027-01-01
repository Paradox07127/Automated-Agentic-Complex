import { pageQuery } from './pageQuery';

/** Screenshot mode, `still=1` in the search or hash query: clocks and countdowns stand. Motion rests through `data-reduce-motion`. */
export const isStill = (query = pageQuery()): boolean => query.get('still') === '1';
