import type { Stage3DProps } from './Stage3D';
import styles from './Stage3D.module.css';

function Planes() {
  return (
    <div className={styles.demoPlanes}>
      {[0, 30, 60].map((z) => (
        <span key={z} className={styles.demoPlane} style={{ translate: `${z}px ${-z / 2}px ${z}px` }} />
      ))}
    </div>
  );
}

export const Stage3DDemos: Array<{ name: string; props: Stage3DProps }> = [
  { name: 'depth', props: { w: 280, h: 200, children: <Planes /> } },
  { name: 'near', props: { w: 280, h: 200, perspective: 300, origin: '20% 30%', children: <Planes /> } },
];
