import styles from './TrainingRoom.module.css';

/** 训练场: the room's light until the live preview, which draws the room itself, lies over it. The page sets the camera: `--room-floor-y`
 *  (the floor line, from the top; default 76.9 %) and `--room-close` (0 the 总览 camera, 1 the closer 档案 one). */
export function TrainingRoom() {
  return (
    <div className={styles.room} aria-hidden="true" data-training-room="" data-stub="TrainingRoom">
      <div className={styles.wall} />
      <div className={styles.ground} />
      <div className={styles.shade} />
    </div>
  );
}
