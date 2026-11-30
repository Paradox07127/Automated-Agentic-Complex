import { Icon, type IconName } from '../Icon';
import { placeAt, type Box } from './WatchKey';
import styles from './CloseKey.module.css';

/** 圆形关闭键：深底白圈里一枚白圆、深色 ✕，带按钮阴影；按下沉到影子上。 */
export interface CloseKeyProps {
  /** 在舞台上的位置和大小 */
  box: Box;
  /** 读屏名称和悬停提示，默认「关闭窗口」 */
  label?: string;
  /** 默认关掉当前窗口 */
  onClick?: () => void;
  /** 默认 ✕ */
  icon?: IconName;
  /** 危险红底，用于退出 */
  danger?: boolean;
}

export function CloseKey({ box, label = '关闭窗口', onClick = () => window.close(), icon = 'close', danger = false }: CloseKeyProps) {
  return (
    <span className={styles.closeNode} {...placeAt(box)} data-stub="CloseKey">
      <button type="button" className={styles.close} aria-label={label} title={label} data-danger={danger || undefined} onClick={onClick}>
        <Icon name={icon} size={14} />
      </button>
    </span>
  );
}

export const CloseKeyDemos: Array<{ name: string; props: CloseKeyProps }> = [
  { name: 'default', props: { box: { width: 32, height: 32 }, onClick: () => undefined } },
  { name: 'small', props: { box: { width: 26, height: 26 }, label: '关闭', onClick: () => undefined } },
  { name: 'quit', props: { box: { width: 32, height: 32 }, label: '退出', icon: 'power', danger: true, onClick: () => undefined } },
];
