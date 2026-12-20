import { useLayoutEffect, useState, type RefObject } from 'react';

/** The element's offset size, measured after every render; 0×0 before it is laid out. */
export function useOwnSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  return size;
}
