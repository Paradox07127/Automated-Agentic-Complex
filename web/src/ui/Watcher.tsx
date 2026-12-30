import { useEffect, useRef, useState } from 'react';
import { fxCalm } from './fx/motion';
import styles from './Watcher.module.css';

/** How near, in px, the pointer is when the pupils are half way out. */
const NEAR = 160;
const SHOUT_MS = 700;

/** The game's drawn eyes, or its drawn face that shouts when it is pressed; the pupils follow the pointer. Without the game's art, nothing. */
export function Watcher({ kind }: { kind: 'eyes' | 'stray' }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shouts, setShouts] = useState(0);
  useEffect(() => {
    if (fxCalm()) return;
    const look = (e: PointerEvent) => {
      const el = ref.current!, r = el.getBoundingClientRect();
      const x = e.clientX - r.x - r.width / 2, y = e.clientY - r.y - r.height / 2, far = Math.hypot(x, y) + NEAR;
      el.style.setProperty('--look-x', String(x / far));
      el.style.setProperty('--look-y', String(y / far));
    };
    window.addEventListener('pointermove', look);
    return () => window.removeEventListener('pointermove', look);
  }, []);
  useEffect(() => {
    if (shouts === 0) return;
    const quiet = setTimeout(() => setShouts(0), SHOUT_MS);
    return () => clearTimeout(quiet);
  }, [shouts]);
  return (
    <span ref={ref} className={styles.watcher} data-kind={kind} data-shouts={shouts > 0 || undefined} aria-hidden="true" onClick={kind === 'stray' ? () => setShouts((n) => n + 1) : undefined}>
      <i />
      <i />
    </span>
  );
}
