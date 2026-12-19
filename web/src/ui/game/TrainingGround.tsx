import styles from './TrainingGround.module.css';

type Seg = readonly [number, number, number, number, number];

/**
 * The game's GridDeco/Far box (30 × 15 × 30 m, 3 m cells) from one camera inside it, in a 100 × 100 view box: the far
 * wall's foot lies on y 70 (the floor line), its top near y 30. Each wall and the ceiling reach toward the camera for
 * three cells and fade out there, as the game fades lines near its camera, so the whole grid stays inside the picture.
 * The kit's contour texture is projected with the same camera.
 */
const CAM = { z: -5.5, y: 1.5, fx: 37.6, fy: 54.7, vpY: 66 };
const HALF = 15;
const TOP = 15;
const CELL = 3;
const NEAR_Z = 6;

const project = (x: number, y: number, z: number): [number, number] => {
  const d = z - CAM.z;
  return [50 + (CAM.fx * x) / d, CAM.vpY - (CAM.fy * (y - CAM.y)) / d];
};

const r = (n: number) => Math.round(n * 100) / 100;

/** [x1, y1, x2, y2, opacity] per segment; a line toward the camera is one segment per cell, fainter cell by cell. */
const GRID: readonly Seg[] = (() => {
  const out = new Map<string, Seg>();
  const add = (a: [number, number, number], b: [number, number, number], o: number) => {
    const [x1, y1] = project(...a);
    const [x2, y2] = project(...b);
    const seg: Seg = [r(x1), r(y1), r(x2), r(y2), o];
    out.set(seg.slice(0, 4).join(' '), seg);
  };
  const steps = (from: number, to: number) => Array.from({ length: Math.round((to - from) / CELL) + 1 }, (_, i) => from + i * CELL);
  const depth = steps(NEAR_Z, HALF).reverse();
  const fade = (i: number) => [1, 0.6, 0.25][i] ?? 0;
  for (const x of steps(-HALF, HALF)) add([x, 0, HALF], [x, TOP, HALF], 1);
  for (const y of steps(0, TOP)) add([-HALF, y, HALF], [HALF, y, HALF], 1);
  depth.slice(1).forEach((z, i) => {
    const o = fade(i);
    for (const side of [-HALF, HALF]) {
      for (const y of steps(0, TOP)) add([side, y, depth[i]!], [side, y, z], o);
      add([side, 0, z], [side, TOP, z], o);
    }
    for (const x of steps(-HALF, HALF)) add([x, TOP, depth[i]!], [x, TOP, z], o);
    add([-HALF, TOP, z], [HALF, TOP, z], o);
  });
  return [...out.values()];
})();

/** Rings of the floor's contour lines in metres on the floor ([x, z, rx, rz]), drawn where the kit has no texture. */
const RINGS: readonly (readonly [number, number, number, number])[] = [
  [-9, 9, 4.2, 2.6], [-9, 9, 2.6, 1.5], [7.5, 10, 5.5, 2.4], [7.5, 10, 3.4, 1.3], [-2, 3.5, 3.2, 1.6], [11, 1.5, 3.6, 2.2], [-12, -1, 2.8, 2.4],
];

const ring = ([cx, cz, rx, rz]: (typeof RINGS)[number]) =>
  Array.from({ length: 48 }, (_, i) => {
    const a = (i / 48) * Math.PI * 2;
    const [x, y] = project(cx + rx * Math.cos(a), 0, cz + rz * Math.sin(a));
    return `${i ? 'L' : 'M'}${r(x)} ${r(y)}`;
  }).join('') + 'Z';

const CONTOURS = RINGS.map(ring);

/** 训练场：角色页整个内容区的灰色场地，照游戏 CharInfo 场景拼：灰色渐变墙穹、地面和淡等高线、远处一整架透视网格线（上下都在画内）；有游戏贴图时墙、地、等高线用贴图。不随主题，在模型画布下面，不接点击。 */
export interface TrainingGroundProps {
  /** Her package draws the game's 3D CharInfo stage in the live preview, her shadow with it; the ground around it is still this one. */
  stage?: boolean | undefined;
}

/**
 * The page sets `--ground-floor-y` (the floor line from the top; default 76.9 %), `--ground-shadow` (0 or 1: her shadow
 * under the stage) and the stage's span: `--ground-stage-l`, `--ground-stage-r` (insets from the sides, default 28 %)
 * and `--ground-stage-b` (from the bottom, default 0).
 */
export function TrainingGround({ stage }: TrainingGroundProps) {
  return (
    <div className={styles.ground} aria-hidden="true" data-training-ground="" data-stub="TrainingGround">
      <i className={styles.wall} />
      <i className={styles.floor} />
      <i className={styles.contour} />
      <svg className={styles.grid} viewBox="0 0 100 100" preserveAspectRatio="none">
        <g className={styles.rings}>
          {CONTOURS.map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
        {GRID.map(([x1, y1, x2, y2, o]) => (
          <line key={`${x1} ${y1} ${x2} ${y2}`} x1={x1} y1={y1} x2={x2} y2={y2} opacity={o < 1 ? o : undefined} />
        ))}
      </svg>
      {!stage && (
        <div className={styles.scene}>
          <i className={styles.disk} data-ground-shadow="" />
        </div>
      )}
      <i className={styles.shade} />
    </div>
  );
}
