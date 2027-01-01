import { useRef, type CSSProperties } from 'react';
import { keyText } from '../../bridge/platformText';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { useGameClip } from '../fx/useGameClip';
import { Icon, type IconName } from '../Icon';
import { Kbd } from '../Kbd';
import { Slab, unit, type Pt, type SlabSkin } from './Slab';
import styles from './WatchKey.module.css';

/** A slab's size, and where it sits on its stage in the stage's px; without left and top it takes its place in the flow. */
export interface Box {
  left?: number;
  top?: number;
  width: number;
  height: number;
}

/** The root's style and its `data-placed` mark (absolute on a stage) for `box`. */
export const placeAt = (b: Box): { style: CSSProperties; 'data-placed'?: '' } =>
  b.left == null || b.top == null
    ? { style: { width: b.width, height: b.height } }
    : { style: { left: b.left, top: b.top, width: b.width, height: b.height }, 'data-placed': '' };

/** The square key, traced from the sprite's alpha edge, in a unit box. */
const SQUARE: readonly Pt[] = [[0.074, 0.061], [0.034, 0.115], [0.034, 0.899], [0.047, 0.932], [0.095, 0.959], [0.865, 0.966], [0.926, 0.946], [0.946, 0.892], [0.946, 0.142], [0.939, 0.101], [0.905, 0.061]];

/** A hover clip on a key (keyboard_btn's Highlighted on a WatchKey): forward on pointer or focus in, back on out. Pressed is
 *  Normal in the game: a press drops the key to rest at once, and it rises again on release. */
export function useClipHover<T extends HTMLElement>(hoverClip: GameClip) {
  const ref = useRef<T>(null);
  const clip = useGameClip(hoverClip, ref);
  // A press focuses the key after its pointerdown: that focus must not lift it while held.
  const held = useRef(false);
  // A clip played from its end, or reversed from its start, would jump to the other end first.
  const up = useRef(false);
  const on = () => {
    if (up.current) return;
    up.current = true;
    void clip.play();
  };
  const off = () => {
    if (!up.current) return;
    up.current = false;
    void clip.reverse();
  };
  return {
    ref,
    onPointerEnter: on,
    onPointerLeave: () => {
      held.current = false;
      off();
    },
    onFocus: () => {
      if (!held.current) on();
    },
    onBlur: off,
    onPointerDown: () => {
      held.current = true;
      up.current = false;
      clip.rest();
    },
    onPointerUp: () => {
      held.current = false;
      on();
    },
  };
}

/** 手表方键 */
export interface WatchKeyProps {
  box: Box;
  /** 键的外形（键自己的 px）；不给是方键 */
  pts?: ReadonlyArray<readonly [number, number]>;
  /** 图标和名字的中心（键自己的 px）；不给是正中 */
  mid?: readonly [number, number];
  big?: boolean;
  /** 底板从键面下露出的方向和距离（键自己的 px，x 右 y 下）；悬停、聚焦时收近一半 */
  shift: readonly [number, number];
  /** 有游戏贴图时左侧第几号大键的底图（1–4，自上而下）；不给是方键 */
  plate?: 1 | 2 | 3 | 4;
  icon: IconName;
  title: string;
  hotkey?: string | undefined;
  dormant?: string | undefined;
  dot?: string | undefined;
  /** 滚动列表里看得见的竖向范围（键自己的 px）：`top` 到 `bottom` 之外看不见，两端往里 `fade` px 渐隐 */
  clip?: { top: number; bottom: number; fade: number } | undefined;
  out?: boolean;
  g?: string;
  onClick: () => void;
}

/** Key face height above the stage: 24 so the face still clears what lies under it in the smallest window, where the tilt
 *  shortens the gap. */
const KEY_DEPTH = 24;
/** The plate's distance under the face: close, so the shift (`shift`) alone sets how much of it shows, as in the game. */
const PLATE_UNDER = 6;

export function WatchKey({ box, pts, mid, big, shift, plate, icon, title, hotkey, dormant, dot, clip, out, g, onClick }: WatchKeyProps) {
  const hover = useClipHover<HTMLButtonElement>(gameClips.keyboardBtnHover);
  const [mx, my] = mid ?? [box.width / 2, box.height / 2];
  // The outline's top right corner: a big key's leans in from its box's.
  const corner = pts?.reduce((a, p) => (p[0] - p[1] > a[0] - a[1] ? p : a));
  const place = placeAt(box);
  const style = clip ? ({ ...place.style, '--clip-top': `${clip.top}px`, '--clip-bottom': `${clip.bottom}px`, '--clip-fade': `${clip.fade}px` } as CSSProperties) : place.style;
  return (
    <span className={styles.slot} {...place} style={style} data-clip={clip ? '' : undefined} data-out={out || undefined} data-g={g} data-stub="WatchKey">
      <button
        type="button"
        className={styles.key}
        data-big={big || undefined}
        aria-label={title}
        aria-description={dormant ?? dot}
        title={dormant}
        data-dormant={dormant ? '' : undefined}
        onClick={onClick}
        data-g="btn"
        {...hover}
      >
        <Slab
          pts={pts ?? unit(SQUARE, box.width, box.height)}
          w={box.width}
          h={box.height}
          depth={KEY_DEPTH}
          under={PLATE_UNDER}
          tone="light"
          shift={shift}
          skin={plate ? (`key${plate}` satisfies SlabSkin) : 'square'}
          g="face"
        >
          <span className={styles.face} style={{ left: mx, top: my }} aria-hidden="true">
            <span className={styles.icon} data-g="icon">
              {/* The game's locked cell: a padlock about a fifth of the key's width. */}
              {dormant ? <Icon name="lock" size={big ? 24 : 20} /> : <Icon name={icon} size={32} />}
            </span>
            <span className={styles.name} data-g="label">
              {title}
            </span>
          </span>
          {dot && <span className={styles.dot} style={corner && { right: box.width - corner[0] + 8, top: corner[1] + 5 }} role="img" aria-label={dot} title={dot} />}
          {hotkey && (
            <span className={styles.hot}>
              <Kbd>{keyText(hotkey)}</Kbd>
            </span>
          )}
        </Slab>
      </button>
    </span>
  );
}
