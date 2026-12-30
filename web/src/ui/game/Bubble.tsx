import type { HTMLAttributes, ReactNode } from 'react';
import { CharacterArt } from '../CharacterArt';
import { UserHead } from './UserHead';
import styles from './Bubble.module.css';

/** 对话气泡和它旁边的头像位 */
export interface BubbleProps extends Pick<HTMLAttributes<HTMLDivElement>, 'tabIndex' | 'onContextMenu' | 'onKeyDown'> {
  kind?: 'her' | 'me' | 'think';
  children?: ReactNode;
  /** 头像图地址；没有或读不出来时用 name 的第一个字；false 不留头像位 */
  head?: string | false | undefined;
  /** 用户的头像；没有时是好友图标 */
  own?: ReactNode;
  name?: string | undefined;
  first?: boolean;
}

export function Bubble({ kind = 'her', children, head, own, name, first = true, ...bubble }: BubbleProps) {
  return (
    <div className={styles.msg} data-stub="Bubble" data-kind={kind}>
      {head !== false && (
        <span className={styles.slot} data-head-slot="" aria-hidden="true">
          {first && (kind === 'me' ? (
            <span data-head="">{own ?? <UserHead />}</span>
          ) : (
            <span className={styles.face} data-head="">
              <CharacterArt src={head} name={name} kind="head" shape="square" w={42} h={42} />
            </span>
          ))}
        </span>
      )}
      <div className={styles.bub} data-bub="" {...bubble}>
        {children}
      </div>
    </div>
  );
}
