import type { GameClipProps } from './GameClip';
import { WatchSample, WheelSample } from './samples';
import { Stage3D } from './Stage3D';
import styles from './samples.module.css';

/** Watch key (Animator keyboard_btn, Highlighted): shadow plate, face, icon and label that float toward the viewer. */
function KeySample() {
  return (
    <Stage3D w={120} h={120}>
      <span className={styles.btn} data-g="btn">
        <span className={styles.btnShadow} />
        <span className={styles.face} data-g="face" />
        <span className={styles.icon} data-g="icon" />
        <span className={styles.label} data-g="label">
          任务
        </span>
      </span>
    </Stage3D>
  );
}

export const GameClipDemos: Array<{ name: string; props: GameClipProps }> = [
  { name: 'watch-in', props: { clip: 'watchIn', children: <WatchSample /> } },
  { name: 'quickmenu-in', props: { clip: 'quickmenuIn', children: <WheelSample /> } },
  { name: 'key-hover', props: { clip: 'keyboardBtnHover', trigger: 'hover', children: <KeySample /> } },
];
