import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { Slider, type SliderProps } from '../../ui';

/** How long a setting's slider rests, its pointer up, before its value takes effect. */
const SETTLE_MS = 300;

const unsettled = new Set<() => void>();
/** Has every slider take effect now with the value it still holds: before what its setting belongs to changes. */
export const settleNow = () => unsettled.forEach((send) => send());

interface SettleSliderProps extends Omit<SliderProps, 'onChange'> {
  /** Takes the value the slider came to rest at. Resolves false when it was not saved: the slider goes back to `value`. */
  onSettle: (v: number) => void | Promise<boolean>;
  /** Each value on the way there. */
  onDrag?: ((v: number) => void) | undefined;
}

/** A settings slider: the handle and the reading follow every move, the setting changes once, SETTLE_MS after the last one; leaving the page sends what still waits. */
export function SettleSlider({ value, onSettle, onDrag, ...slider }: SettleSliderProps) {
  // The moved-to value until the saved one catches up with it.
  const [live, setLive] = useState<number | null>(null);
  if (live !== null && live === value) setLive(null);
  const waiting = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drag = useRef<AbortController | null>(null);
  const latest = useRef(onSettle);
  latest.current = onSettle;

  const send = useCallback(() => {
    unsettled.delete(send);
    clearTimeout(timer.current);
    const v = waiting.current;
    waiting.current = null;
    if (v === null) return;
    void Promise.resolve(latest.current(v)).then((ok) => {
      if (ok === false) setLive((l) => (l === v ? null : l));
    });
  }, []);
  const rest = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(send, SETTLE_MS);
  };
  const release = () => {
    drag.current?.abort();
    drag.current = null;
    if (waiting.current !== null) rest();
  };
  const press = (e: PointerEvent) => {
    if ((e.target as HTMLInputElement).type !== 'range' || drag.current) return;
    clearTimeout(timer.current);
    drag.current = new AbortController();
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, release, { signal: drag.current.signal });
  };
  useEffect(
    () => () => {
      drag.current?.abort();
      send();
    },
    [],
  );
  return (
    <div style={{ display: 'contents' }} onPointerDown={press}>
      <Slider
        {...slider}
        value={live ?? value}
        onChange={(v) => {
          setLive(v);
          onDrag?.(v);
          waiting.current = v;
          unsettled.add(send);
          if (!drag.current) rest();
        }}
      />
    </div>
  );
}
