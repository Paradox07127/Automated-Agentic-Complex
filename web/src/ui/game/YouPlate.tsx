import type { ReactNode } from 'react';
import styles from './YouPlate.module.css';

/** 用户名牌（百科 .w-you） */
export interface YouPlateProps {
  /** 称呼；没有时给 null，显示 `empty` */
  name: string | null;
  note?: ReactNode;
  empty: string;
  label: string;
  pressed: boolean;
  onClick: () => void;
  /** 圆里的头像，点它换头像 */
  avatar: ReactNode;
  avatarLabel: string;
  onAvatar: () => void;
}

export function YouPlate({ name, note, empty, label, pressed, onClick, avatar, avatarLabel, onAvatar }: YouPlateProps) {
  return (
    <span className={styles.plate} data-stub="YouPlate" data-none={name == null || undefined}>
      <button type="button" aria-pressed={pressed} aria-label={label} onClick={onClick}>
        <span className={styles.who}>
          <b title={name ?? undefined}>{name ?? empty}</b>
          {note != null && <span title={typeof note === 'string' ? note : undefined}>{note}</span>}
        </span>
      </button>
      <button type="button" className={styles.ring} aria-label={avatarLabel} title={avatarLabel} onClick={onAvatar}>
        {avatar}
      </button>
    </span>
  );
}
