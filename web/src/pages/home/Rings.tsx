import { memo, type CSSProperties, type ReactNode } from 'react';
import { WatchDeco } from '../../ui/game';
import { around, at, CROSSES, GLOWS, RING_DOTS, TECHLINES, TICKS, TRIANGLES } from './geometry';
import styles from './Rings.module.css';

const ring = (d: number, x = 0, y = 0) => at(around(x, y, d, d));

/** A zero-size pivot `x`, `y` from the ring centre and `z` toward the viewer (the game's depth ×−0.5); the watch clips
 *  scale and turn it. */
function Node({ g, x = 0, y = 0, z = 0, children }: { g?: string; x?: number; y?: number; z?: number; children: ReactNode }) {
  return (
    <div className={styles.node} style={{ left: `calc(50% + ${x}px)`, top: `calc(50% + ${y}px)`, transform: z ? `translateZ(${z}px)` : undefined }} data-g={g}>
      {children}
    </div>
  );
}

/** Pieces of one node that lie in its plane and only move with it: drawn into one layer, not one each. */
function Flat({ children }: { children: ReactNode }) {
  return <div className={styles.flat}>{children}</div>;
}

/** A line `width` wide along the circle of radius `r`, `sweep`° clockwise from the right, then all turned by `turn`°. In 15° pieces:
 *  Chromium keeps no pixels for a tile that no piece's box meets, and one path's box is the whole square. Each starts a little early, so no seam shows. */
function Arc({ r, width, sweep = 360, turn, className, g }: { r: number; width: number; sweep?: number; turn?: number; className: string; g?: string }) {
  const p = (deg: number) => `${r * Math.cos((deg * Math.PI) / 180)} ${r * Math.sin((deg * Math.PI) / 180)}`;
  const d = 2 * r + width;
  return (
    <svg className={`${styles.ring} ${className}`} style={{ ...ring(d), rotate: `${turn ?? 0}deg` }} viewBox={`${-d / 2} ${-d / 2} ${d} ${d}`} strokeWidth={width} data-g={g}>
      {Array.from({ length: Math.ceil(sweep / 15) }, (_, i) => (
        <path key={i} d={`M${p(i * 15 - 0.05)}A${r} ${r} 0 0 1 ${p(Math.min(i * 15 + 15, sweep))}`} />
      ))}
    </svg>
  );
}

/** The two 36° yellow arcs (filled radial360 0.1 from the right), turned to where the game's flipped images put them. */
const ARCS = [-20.1, 165.8] as const;

/** The game's bent mesh seen on the tipped watch, the ring at the right: four lines 2.3 px apart, flat, up 7 px over the middle, flat. */
const BUNDLE = [8, 10.3, 12.6, 14.9].map((y) => `M100 ${y}H74L44 ${y - 7}H0`).join('');

/** The decoration under the map's content: out ring, side frames, yellow ring, mesh ring, triangles, main ring, arcs, tech lines, blue ring, ticks. */
export const Rings = memo(function Rings() {
  return (
    <div className={styles.rings} aria-hidden="true">
      <Node g="outRing">
        <Arc r={408.8} width={0.8} className={styles.out!} g="outRingImg" />
        <Flat>
          {RING_DOTS.map(([x, y]) => (
            <WatchDeco key={`${x}-${y}`} part="ringDot" className={styles.dot} style={ring(7.5, x, y)} />
          ))}
        </Flat>
      </Node>
      <Node g="decoOut" z={-50}>
        <Flat>
          <WatchDeco part="sideFrame" className={`${styles.frame} ${styles.frameL}`} style={at({ left: -490.5, top: -232.5, width: 174, height: 465 })} />
          <WatchDeco part="sideFrame" className={styles.frame} style={at({ left: 317, top: -232.5, width: 174, height: 465 })} />
        </Flat>
      </Node>
      <Node g="yellowRing" z={-50} y={-19.5}>
        <Flat>
          <WatchDeco part="dotGrid" className={`${styles.ring} ${styles.grid}`} style={ring(452.6, 0, -0.5)} />
          <Arc r={255.1} width={1.6} className={styles.fill!} />
        </Flat>
      </Node>
      <Node g="mesh" z={-61} x={3.5} y={-25.5}>
        <span className={`${styles.ring} ${styles.mesh}`} style={ring(375)} />
      </Node>
      <Node g="triangles" z={-35}>
        <Flat>
          {TRIANGLES.map(([x, y, a]) => (
            <WatchDeco key={a} part="triangle" className={styles.tri} style={{ ...at(around(x, y, 34.4, 34.6)), transform: `rotate(${a}deg)` }} />
          ))}
        </Flat>
      </Node>
      <Node g="mainRing">
        <WatchDeco part="mainRing" className={`${styles.ring} ${styles.main}`} style={ring(655.9)} g="mainRingImg" />
        <WatchDeco part="wordmark" className={styles.wordmark} style={at(around(0, 249.5, 81.3, 17.6))} g="wordmark">
          <WatchDeco part="wordmarkBloom" className={styles.bloom} />
        </WatchDeco>
      </Node>
      <Node g="yellowLine" z={7} y={14}>
        <Flat>
          {ARCS.map((a) => (
            <Arc key={a} r={216.5} width={3.25} sweep={36} turn={a} className={styles.arc!} />
          ))}
        </Flat>
      </Node>
      <Node g="techlines" z={16}>
        {TECHLINES.map(({ x, y, angle, length, right, yellow }, i) => (
          <span
            key={`${x}-${y}`}
            className={styles.tech}
            style={{ left: x - length, top: y - 11.5, width: length, height: 16, transform: `rotate(${angle}deg)${right ? ' scaleX(-1)' : ''}` }}
            data-yellow={yellow}
          >
            <span className={styles.sweep} data-g={i < 4 ? `techline${i + 1}` : i === 4 ? 'techlineYellowL' : 'techlineYellowR'}>
              <svg viewBox="0 0 100 16" preserveAspectRatio="none">
                <path d={BUNDLE} />
              </svg>
            </span>
          </span>
        ))}
      </Node>
      <Node g="blueRing" z={-160} y={-20}>
        <WatchDeco part="blueRing" className={`${styles.ring} ${styles.blue}`} style={ring(331.3)} g="blueRingImg" />
        {[45, -45, 90].map((a, i) => (
          <span key={a} className={styles.beam} style={{ ...at(around(0, 0, 1, 1200)), rotate: `${a}deg` }} data-g={`blueLine${i + 1}`} />
        ))}
      </Node>
      <Node z={25}>
        {TICKS.map((t, i) => (
          <span key={t.m} className={styles.tick} style={{ ...at(around(t.x, t.y, 126.5, 206.5)), transform: `matrix(${t.m},0,0)` }} data-g={`tick${i + 1}`}>
            <WatchDeco part="tick" className={styles.tickGhost} />
            <WatchDeco part="tick" className={styles.tickLine} data-fill={t.fill} style={t.amount ? ({ '--amount': `${t.amount * 100}%` } as CSSProperties) : undefined} />
          </span>
        ))}
      </Node>
    </div>
  );
});

export const Logo = memo(function Logo() {
  return (
    <div className={styles.rings} aria-hidden="true">
      <Node g="logo" y={6.35}>
        <WatchDeco part="logo" className={styles.logo} style={ring(70.5)} />
      </Node>
    </div>
  );
});

export const Backdrop = memo(function Backdrop() {
  return (
    <div className={styles.rings} aria-hidden="true">
      <Node g="dots">
        <Flat>
          {CROSSES.map(([x, y, a]) => (
            <WatchDeco key={`${x}-${y}`} part="cross" className={styles.cross} style={{ ...at(around(x, y, 13, 13)), opacity: a }} />
          ))}
        </Flat>
      </Node>
      {GLOWS.map((b, i) => (
        <span key={b.left} className={styles.glow} style={at(b)}>
          <span style={{ opacity: i === 0 ? 0.6 : 0.35 }} data-g={i === 0 ? 'glowLeft' : 'glowRight'} />
        </span>
      ))}
    </div>
  );
});
