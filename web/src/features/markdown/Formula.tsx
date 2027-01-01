import { memo, useLayoutEffect, useRef } from 'react';
import styles from './Formula.module.css';

type Katex = typeof import('./katex');
/** KaTeX with its styles and fonts, loaded with the first formula. */
let katex: Katex | undefined;
const load = async () => (katex ??= await import('./katex'));

/** A formula, typeset; its `source` when it cannot be. */
export const Formula = memo(function Formula({ tex, display, source }: { tex: string; display: boolean; source: string }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const into = box.current!;
    if (katex) katex.draw(into, tex, display, source);
    else load().then((k) => k.draw(into, tex, display, source), () => void (into.textContent = source));
  }, [tex, display, source]);
  return <span ref={box} className={styles.formula} data-formula={source} data-display={display || undefined} />;
});
