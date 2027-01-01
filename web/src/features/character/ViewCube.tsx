import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './ViewCube.module.css';

/** The inspect camera's pitch limit in degrees, either way: the top and bottom faces look from it. */
export const TILT_MAX = 80;

/** Each face's view; without `turn` the camera keeps its own. The right face is turn −90, where a drag to the left takes the camera. */
const FACES = [
  { face: 'front', turn: 0, tilt: 0 },
  { face: 'right', turn: -90, tilt: 0 },
  { face: 'back', turn: 180, tilt: 0 },
  { face: 'left', turn: 90, tilt: 0 },
  { face: 'top', tilt: TILT_MAX },
  { face: 'bottom', tilt: -TILT_MAX },
] as const;
const AXES = ['x', 'y', 'z'] as const;
/** Pixels a press moves before it is a drag. */
const DRAG_SLOP = 4;

interface ViewCubeProps {
  turn: number;
  tilt: number;
  aim: (turn: number, tilt: number) => void;
  spin: (dx: number, dy: number) => void;
  spinEnd?: () => void;
  className?: string;
}

export function ViewCube({ turn, tilt, aim, spin, spinEnd, className }: ViewCubeProps) {
  const { t } = useTranslation('character');
  const drag = useRef<{ id: number; x: number; y: number; on: boolean } | null>(null);
  const dragged = useRef(false);
  const [turning, setTurning] = useState(false);
  const down = (e: ReactPointerEvent) => {
    if (drag.current?.on || e.button !== 0) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, on: false };
    dragged.current = false;
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d?.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.on) {
      // Not captured yet, so a release outside the cube is not heard here.
      if (e.buttons === 0) {
        drag.current = null;
        return;
      }
      if (Math.hypot(dx, dy) < DRAG_SLOP) return;
      d.on = true;
      dragged.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      setTurning(true);
    }
    d.x = e.clientX;
    d.y = e.clientY;
    spin(dx, dy);
  };
  const up = (e: ReactPointerEvent) => {
    if (drag.current?.id !== e.pointerId) return;
    const on = drag.current.on;
    drag.current = null;
    setTurning(false);
    if (on) spinEnd?.();
  };
  return (
    <div
      className={className ? `${styles.cube} ${className}` : styles.cube}
      role="group"
      aria-label={t('viewCube.label')}
      data-turning={turning || undefined}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onClickCapture={(e) => {
        // A key's press (detail 0) always counts.
        if (dragged.current && e.detail > 0) e.stopPropagation();
        dragged.current = false;
      }}
    >
      <div className={styles.box} style={{ '--turn': `${turn}deg`, '--tilt': `${tilt}deg` } as CSSProperties}>
        {FACES.map((f) => (
          <button
            key={f.face}
            type="button"
            className={styles.face}
            data-face={f.face}
            aria-label={t(`viewCube.to.${f.face}`)}
            onClick={() => aim('turn' in f ? f.turn + 360 * Math.round((turn - f.turn) / 360) : turn, f.tilt)}
          />
        ))}
        {AXES.map((a) => (
          <span key={a} className={styles.axis} data-axis={a} aria-hidden="true">
            <i />
            <i />
          </span>
        ))}
        {AXES.map((a) => (
          <b key={a} className={styles.letter} data-axis={a} aria-hidden="true">
            {a.toUpperCase()}
          </b>
        ))}
      </div>
    </div>
  );
}
