import { useTranslation } from 'react-i18next';
import { Btn } from '../../ui';
import { Bubble } from '../../ui/game';
import { MessageText } from '../../features/message';
import { useMessageMenu, type MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { Who } from './TextMessage';
import type { Stickers } from './useChatData';
import styles from './Messages.module.css';

interface SideMessageProps extends MessageMenuProps {
  at: number;
  text: string;
  streaming?: boolean;
  roleName: string;
  /** Title of the foreground task when this answer started. */
  frontTitle: string | null;
  onFront: () => void;
  /** Without 派发任务与定时任务 there is none. */
  onQueue?: (() => void) | undefined;
  /** Why 派发任务 is off (her character is not on the desktop), else null. */
  queueOff?: string | null;
  /** Her head picture; without it a grey square. */
  headUrl?: string;
  /** The sticker she sent with it. */
  sticker?: Stickers[string];
}

/** Side answer while the foreground runs: the 「旁路」 tag and a link up to the task over her bubble, 「派发任务」 under it. */
export function SideMessage({ at, text, streaming, roleName, frontTitle, onFront, onQueue, queueOff, headUrl, sticker, ...menuProps }: SideMessageProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { onContextMenu, onKeyDown, menu } = useMessageMenu(text, undefined, menuProps);
  const row = useRowIn<HTMLDivElement>(true);
  return (
    <div ref={row} className={styles.msg} data-g="cell" data-kind="side" data-first data-new aria-label={t('side.label')}>
      <Who name={roleName} at={at} />
      <span className={`${styles.foot} ${styles.sideHead}`}>
        <span className={styles.tag}>{t('side.tag')}</span>
        {frontTitle && (
          <Btn variant="text" size="sm" onClick={onFront}>
            {t('side.front', { title: frontTitle })}
          </Btn>
        )}
      </span>
      {text && (
        <Bubble head={headUrl} name={roleName} first tabIndex={-1} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
          <MessageText text={text} streaming={streaming} />
        </Bubble>
      )}
      {sticker && !streaming && <img className={styles.sticker} src={sticker.src} alt={t('message.sticker', { name: roleName })} draggable={false} />}
      <div className={`${styles.foot} ${styles.actions}`}>
        {onQueue && (
          <Btn size="sm" variant="ghost" icon="plus" disabled={queueOff != null} disabledReason={queueOff ?? undefined} onClick={onQueue}>
            {t('common:actions.assignTask')}
          </Btn>
        )}
        <span className={styles.cap}>{t('side.note')}</span>
      </div>
      {menu}
    </div>
  );
}
