import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { pageQuery } from '../../ui/pageQuery';
import styles from './TitleRoot.module.css';

/** `stack.html#/title?name=…&en=…`: 雷霆大字, the new character's name in the game's big white area title, shown still in the
 *  middle of the screen she stands on while a character switch runs. Native covers that screen, shows the page once it has
 *  loaded and closes it after the avatar shows her (at least 4 s, at most 12 s); the page takes no pointer and calls nothing. */
export function TitleRoot() {
  const q = pageQuery();
  const name = q.get('name') ?? '';
  const en = q.get('en') ?? '';
  // Gap between glyphs as a share of the screen width: wide for short names, near 0.2 % for long ones.
  const n = [...name].length;
  const gap = 0.002 + 0.019875 * Math.exp(-(n - 1));
  const nameRef = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState<number>();
  useLayoutEffect(() => {
    const el = nameRef.current;
    if (!el) return;
    const fit = () => {
      const full = 0.2472 * window.innerHeight;
      const now = el.style.fontSize ? parseFloat(el.style.fontSize) : full;
      // The width is n gaps plus a part that scales with the font size.
      const gaps = n * gap * window.innerWidth;
      const perPx = (el.getBoundingClientRect().width - gaps) / now;
      const fits = (0.96 * window.innerWidth - gaps) / perPx;
      setSize(fits < full ? fits : undefined);
    };
    fit();
    // The name's width is the web font's once it has loaded.
    void document.fonts?.ready.then(fit);
  }, [n, gap]);
  return (
    <div className={styles.root} data-surface-root="title">
      <div className={styles.block} data-slot="block" style={{ '--gap': `${gap * 100}vw` } as CSSProperties}>
        <i className={styles.shadow} data-slot="shadow" aria-hidden="true" />
        <span ref={nameRef} className={styles.name} data-slot="name" style={size ? { fontSize: `${size}px` } : undefined}>
          {name}
        </span>
        {en && (
          <span className={styles.sub} data-slot="sub">
            {en}
          </span>
        )}
      </div>
    </div>
  );
}
