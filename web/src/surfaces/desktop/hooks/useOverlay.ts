import { useEffect, useRef, useState } from 'react';
import { useNote } from './useNote';
import { useOwnSize } from './useOwnSize';
import { useRegions } from './useRegions';

/** What a panel over her screen keeps: the state native pushes, the page's and the panel's elements, the panel's size and its note. */
export function useOverlay<S>(onState: (cb: (s: S) => void) => () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<S | null>(null);
  const size = useOwnSize(box);
  const [note, setNote] = useNote();
  useEffect(() => onState(setState), []);
  useRegions(ref);
  return { ref, box, state, size, note, setNote };
}
