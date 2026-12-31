import { useRef, type ReactNode } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { useGameClip } from '../fx/useGameClip';
import { Icon } from '../Icon';
import styles from './CommFloat.module.css';

/** 场景通讯浮窗的标题板：名字在左，右端是青块、人形图和灰签，签上是 `close`，没有时是条码；拖它移动整个窗 */
export function CommTitle({ name, speaking, close }: { name: string; speaking: boolean; close?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsSideIn, ref, { autoplay: true });
  return (
    <div ref={ref} className={styles.title} data-stub="CommTitle" data-drag="">
      <span className={styles.name} data-g="sideName" title={name}>
        {name}
      </span>
      <span className={styles.block} data-speaking={speaking || undefined} data-close={close ? '' : undefined} aria-hidden="true">
        <i className={styles.check} data-g="sideCheck1" />
        <i className={styles.check} data-g="sideCheck2" />
        <i className={styles.check} data-g="sideCheck3" />
        <i className={styles.cyan} data-g="sideBlock" />
        <i className={styles.arrow} data-g="sideArrow" />
        <i className={styles.figures} data-g="sideFigures" />
        <i className={styles.tab} data-g="sideTab" />
      </span>
      {close && <span className={styles.close}>{close}</span>}
    </div>
  );
}

/** 正文板：深色玻璃、内外两圈细线、右上缺口里的三色短线和板下的短划；blur：外壳在玻璃下模糊桌面，底色变浅 */
export function CommPlate({ blur }: { blur: boolean }) {
  return (
    <span className={styles.plate} data-stub="CommPlate" aria-hidden="true">
      <i className={styles.glass} data-blur={blur ? '' : undefined} />
      <i className={styles.rim} />
      <i className={styles.lines} />
      <i className={styles.marks} />
    </span>
  );
}

/** 对话行旁的头像：缺口白圈和点阵光晕；没有图时用名字的第一个字，用户的是人形图标 */
export function CommFace({ head, name }: { head?: string | null; name?: string }) {
  return (
    <span className={styles.face} data-stub="CommFace" data-me={name == null || undefined} aria-hidden="true">
      <span>{head ? <img src={head} alt="" /> : name == null ? <Icon name="user" size={24} /> : [...name][0]}</span>
    </span>
  );
}

/** 底栏上的白线 */
export function CommRule() {
  return <i className={styles.rule} data-stub="CommRule" aria-hidden="true" />;
}
