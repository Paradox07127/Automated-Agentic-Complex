import { useEffect, useRef, useState } from 'react';
import type { VisitorState } from '../../../../protocol/ui-bridge/desktop.mts';
import { getBridge } from '../../bridge';
import { animate, fxCalm } from '../../ui/fx/motion';
import { useRegions } from './hooks/useRegions';
import styles from './VisitorRoot.module.css';

/** The size in px of each dragon's frame on its sheet, drawn at twice the size it is shown at. */
const FRAMES: Record<number, { w: number; h: number }> = { 1: { w: 298, h: 374 }, 2: { w: 302, h: 388 }, 3: { w: 164, h: 300 } };
const COLUMNS = 10, COUNT = 48, FPS = 12;
const STAY_MS = 14_000;
const HOPS = 4;

/** `HOPS` hops from `from` to `to`, shares of its width past its place. */
const hops = (from: number, to: number, turn: number): Keyframe[] => Array.from({ length: HOPS * 2 + 1 }, (_, i) => ({
  transform: `translate(${from + ((to - from) * i) / (HOPS * 2)}%, ${i % 2 ? -7 : 0}%) scaleX(${turn})`, easing: i % 2 ? 'ease-in' : 'ease-out',
}));

/** One dragon: it hops in from its side of the screen, stands about, and hops off again, at once when it is pressed. */
function Dragon({ who, side }: VisitorState) {
  const ref = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLImageElement>(null);
  const leave = useRef<(ms: number) => void>(() => {});
  // Drawn looking to the left, so it looks into the screen from the right side.
  const { w, h } = FRAMES[who]!, turn = side === 'right' ? 1 : -1, out = turn * 130;
  useEffect(() => {
    const el = ref.current!, calm = fxCalm();
    let leaving = false, going: Animation | null = null;
    const move = (from: number, to: number, facing: number, duration: number) => animate(el, calm ? [from, to].map((at) => ({ opacity: at ? 0 : 1, transform: `scaleX(${facing})` }))
      : hops(from, to, facing), { duration, fill: 'forwards' });
    leave.current = (ms) => {
      if (leaving) return;
      leaving = true;
      const gone = () => void getBridge().visitor.gone();
      going = move(0, out, -turn, ms);
      if (going) going.finished.then(gone, () => {});
      else gone();
    };
    const coming = move(out, 0, turn, 1500);
    const film = calm ? null : animate(sheet.current!, Array.from({ length: COUNT + 1 }, (_, i) => {
      const at = Math.min(i, COUNT - 1);
      return { transform: `translate(${(-(at % COLUMNS) * w) / 2}px, ${(-Math.floor(at / COLUMNS) * h) / 2}px)`, easing: 'steps(1, end)' };
    }), { duration: (COUNT / FPS) * 1000, iterations: Infinity });
    const stay = setTimeout(() => leave.current(1500), STAY_MS);
    return () => {
      clearTimeout(stay);
      coming?.cancel();
      film?.cancel();
      going?.cancel();
    };
  }, [who, side]);
  return (
    <button ref={ref} type="button" className={styles.dragon} data-region="" data-side={side} tabIndex={-1} aria-hidden="true" onClick={() => leave.current(550)}
      style={{ width: w / 2, height: h / 2 }}>
      <img ref={sheet} src={`/game-ui/visitor/${who}.webp`} alt="" draggable={false} style={{ width: (COLUMNS * w) / 2 }} />
    </button>
  );
}

/** `stack.html#/visitor`: the small dragon that looks in now and then. */
export function VisitorRoot() {
  const root = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<VisitorState | null>(null);
  useEffect(() => getBridge().visitor.onState(setState), []);
  useRegions(root);
  return <div ref={root} className={styles.root}>{state && <Dragon {...state} />}</div>;
}
