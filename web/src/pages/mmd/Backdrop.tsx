import opStyles from '../character/Operator.module.css';
import page from './Page.module.css';
import styles from './Backdrop.module.css';

const RINGS = [1350, 1130, 1900, 2500];
/** Each arrow's place in the stage's width, its own width, and how much of it shows. */
const ARROWS = [[60, 26, 0.6], [65, 38, 0.4], [71.5, 44, 0.34], [79, 60, 0.3], [89, 76, 0.26]] as const;

/** What lies under the preview: rings, and a band of light behind her. `deck`: the page has its player along the foot. */
export function Backdrop({ deck }: { deck: boolean }) {
  return (
    <div className={styles.ground} data-theme="dark" data-cut="ground" aria-hidden="true">
      <div className={`${opStyles.op} ${page.sized} ${styles.scene}`} data-foot={deck || undefined}>
        {RINGS.map((size, i) => <i key={size} className={styles.ring} data-i={i} style={{ width: size, height: size }} />)}
        <div className={styles.stage}>
          <i className={styles.beam} />
          <i className={styles.halo} />
          <i className={styles.dust} />
          {ARROWS.map(([left, width, opacity], i) => <i key={left} className={styles.arrow} data-wide={i > 2 || undefined} style={{ left: `${left}%`, width, opacity }} />)}
        </div>
      </div>
    </div>
  );
}
