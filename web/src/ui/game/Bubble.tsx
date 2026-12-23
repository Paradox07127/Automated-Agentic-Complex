import type { HTMLAttributes, ReactNode } from 'react';
import { CharacterArt } from '../CharacterArt';
import { Icon } from '../Icon';
import styles from './Bubble.module.css';

/** 对话气泡和它旁边的头像位 */
export interface BubbleProps extends Pick<HTMLAttributes<HTMLDivElement>, 'tabIndex' | 'onContextMenu' | 'onKeyDown'> {
  kind?: 'her' | 'me' | 'think';
  children?: ReactNode;
  /** 头像图地址；没有或读不出来时用 name 的第一个字；false 不留头像位。用户的头像是好友图标 */
  head?: string | false | undefined;
  name?: string | undefined;
  first?: boolean;
  /** round：38 px 圆头像；square：对话页的 42 px 方头像 */
  headLook?: 'round' | 'square';
}

export function Bubble({ kind = 'her', children, head, name, first = true, headLook = 'round', ...bubble }: BubbleProps) {
  return (
    <div className={styles.msg} data-stub="Bubble" data-kind={kind} data-head-look={headLook}>
      {head !== false && (
        <span className={styles.slot} data-head-slot="" aria-hidden="true">
          {first && (
            <span className={styles.face} data-head="">
              {kind === 'me' ? <Icon name="user" size={20} /> : <CharacterArt src={head} name={name} kind="head" shape={headLook} w={headLook === 'round' ? 38 : 42} h={headLook === 'round' ? 38 : 42} />}
            </span>
          )}
        </span>
      )}
      <div className={styles.bub} data-bub="" {...bubble}>
        {children}
      </div>
    </div>
  );
}
