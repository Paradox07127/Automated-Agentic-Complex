import { useId, type CSSProperties, type ReactNode } from 'react';
import styles from './Slab.module.css';

export type Pt = readonly [number, number];

/** A closed path through `pts` with each corner rounded by up to `r` (less where an edge is shorter than 2r). */
function roundPath(pts: readonly Pt[], r: number): string {
  const n = pts.length;
  const cut = (a: Pt, b: Pt, d: number): Pt => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const t = Math.min(d, len / 2) / len;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  };
  const f = (p: Pt) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
  let d = '';
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const a = cut(p, pts[(i + n - 1) % n]!, r);
    const b = cut(p, pts[(i + 1) % n]!, r);
    d += `${i === 0 ? 'M' : 'L'}${f(a)} Q${f(p)} ${f(b)} `;
  }
  return `${d}Z`;
}

/** `pts` given in a unit box, scaled to `w`×`h`. */
export const unit = (pts: readonly Pt[], w: number, h: number): Pt[] => pts.map(([u, v]) => [u * w, v * h]);

/** Light keys, dark glass plates, the yellow bar slots. */
type Tone = 'light' | 'dark' | 'yellow';

/** The game sprite a slab wears: the watch's four large keys, its square key, the two bar slots, the news banner and the clock
 *  strip. */
export type SlabSkin = 'key1' | 'key2' | 'key3' | 'key4' | 'square' | 'slotL' | 'slotR' | 'banner' | 'wallet';

export interface SlabProps {
  /** Outline in the slab's own px, inside `w`×`h`. */
  pts: readonly Pt[];
  w: number;
  h: number;
  /** Height of the face above its plate, in stage px. An ancestor's `--press` scales it. */
  depth: number;
  tone: Tone;
  /** Where the plate shows from under the face, in stage px; down-right when not given. An ancestor's `--sink` scales it. */
  shift?: Pt;
  /** The plate's distance under the face, in stage px; without it the plate lies on the stage. */
  under?: number;
  /** The game sprite drawn in place of the face (and of the plate under a key); the outline stays the face's hit shape. */
  skin?: SlabSkin;
  /** data-g of the face, for a clip that drives its opacity. */
  g?: string;
  /** Content on the face; it rides up and down with it. */
  children?: ReactNode;
}

/** Widths inward from the outline: the rim, then to the face (the sprites' 3 px and 6 px at half size). */
const RIM = 1.5;
const INSET = 3;

/**
 * Two layers, as the game's keys are a Shadow image with the Btn image 30 units above it. The plate is the shadow: the
 * same outline offset down-right, dark and see-through with the sprite's bright rim, so it stays apart from the face on
 * a light frosted ground. The face above it has a bright rim along the outline, a stroke clipped to it. Without a sprite
 * the see-through face starts inside the rim, cut by a mask.
 */
export function Slab({ pts, w, h, depth, tone, shift = [1.85, 1.2], under, skin, g, children }: SlabProps) {
  const id = useId();
  const path = roundPath(pts, 4);
  const box = { width: w, height: h, viewBox: `0 0 ${w} ${h}`, overflow: 'visible', 'aria-hidden': true } as const;
  return (
    <span
      className={styles.slab}
      data-tone={tone}
      data-skin={skin}
      data-under={under == null ? undefined : ''}
      style={{ '--depth': `${depth}px`, '--shift-x': `${shift[0]}px`, '--shift-y': `${shift[1]}px`, ...(under == null ? {} : { '--under': `${under}px` }) } as CSSProperties}
    >
      <svg className={styles.plate} {...box}>
        <path d={path} />
        <path className={styles.plateRim} d={path} strokeWidth={RIM * 2} clipPath={`url(#${id}c)`} />
      </svg>
      <svg className={styles.top} data-g={g} {...box}>
        <defs>
          {!skin && (
            <>
              <linearGradient id={`${id}f`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" className={styles.faceTop} />
                <stop offset="0.55" className={styles.faceMid} />
                <stop offset="1" className={styles.faceBot} />
              </linearGradient>
              <mask id={`${id}m`} maskUnits="userSpaceOnUse" x={0} y={0} width={w} height={h}>
                <path d={path} fill="white" stroke="black" strokeWidth={INSET * 2} />
              </mask>
            </>
          )}
          <clipPath id={`${id}c`}>
            <path d={path} />
          </clipPath>
        </defs>
        <path className={styles.face} d={path} {...(skin ? {} : { fill: `url(#${id}f)`, mask: `url(#${id}m)` })} />
        <path className={styles.rim} d={path} strokeWidth={RIM * 2} clipPath={`url(#${id}c)`} />
      </svg>
      {children != null && <span className={styles.content}>{children}</span>}
    </span>
  );
}
