import { useEffect, type RefObject } from 'react';
import { getBridge } from '../../../bridge';

/** A size within this many px of the last one sent is not reported, so sub-pixel layout jitter does not resize the panel. */
const CONTENT_SIZE_STEP = 2;

/** Reports the element's size as the panel's content size whenever it changes; native sizes the panel to it. */
export function useContentSize(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current!;
    let sent = { width: 0, height: 0 };
    const report = () => {
      const r = el.getBoundingClientRect();
      const size = { width: Math.round(r.width), height: Math.round(r.height) };
      // A closing panel collapses to nothing; native keeps the last size and rejects an empty one.
      if (size.width === 0 || size.height === 0) return;
      if (Math.abs(size.width - sent.width) < CONTENT_SIZE_STEP && Math.abs(size.height - sent.height) < CONTENT_SIZE_STEP) return;
      sent = size;
      getBridge().window.setContentSize(size);
    };
    // A hidden panel gets no resize observation.
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
}
