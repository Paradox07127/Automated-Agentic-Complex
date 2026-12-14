import { useTranslation } from 'react-i18next';
import { Btn } from '../../ui';
import { MessageText } from '../../features/message';
import { useMessageMenu, type MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { Head, Who } from './TextMessage';
import styles from './Messages.module.css';

export interface SideMessageProps extends MessageMenuProps {
  at: number;
  text: string;
  streaming?: boolean;
  roleName: string;
  /** Title of the foreground task when this answer started. */
  frontTitle: string | null;
  onFront: () => void;
  onQueue: () => void;
  /** Why 派发任务 is off (her character is not on the desktop), else null. */
  queueOff?: string | null;
  /** Her head picture; without it the first character of `roleName`. */
  headUrl?: string | undefined;
  /** First of consecutive messages by this speaker. */
  first?: boolean;
  /** Came in while the page was open. */
  fresh?: boolean;
}

/** Side answer while the foreground runs: her bubble under the 「旁路」 tag and 只读, a link up to the task, 「派发任务」. */
export function SideMessage({ at, text, streaming, roleName, frontTitle, onFront, onQueue, queueOff, headUrl, first = true, fresh, ...menuProps }: SideMessageProps) {
  const { t } = useTranslation(['chat', 'common']);
  const { onContextMenu, onKeyDown, menu } = useMessageMenu(text, undefined, menuProps);
  const row = useRowIn<HTMLDivElement>(!!fresh);
  return (
    <div ref={row} className={styles.msg} data-g="cell" data-kind="side" data-first={first || undefined} data-new={fresh || undefined} aria-label={t('side.label')}>
      <Who name={roleName} at={at} />
      {first && <Head name={roleName} url={headUrl} />}
      <div className={styles.stack}>
        <span className={styles.sideHead}>
          <span className={styles.tag}>{t('side.tag')}</span>
          <span>{t('side.readOnly')}</span>
        </span>
        {frontTitle && (
          <Btn variant="text" size="sm" onClick={onFront}>
            {t('side.front', { title: frontTitle })}
          </Btn>
        )}
        <div className={styles.bub} data-first={first || undefined} tabIndex={0} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
          <MessageText text={text} streaming={streaming} />
        </div>
        <div className={styles.actions}>
          <Btn size="sm" variant="ghost" icon="plus" disabled={queueOff != null} disabledReason={queueOff ?? undefined} onClick={onQueue}>
            {t('common:actions.assignTask')}
          </Btn>
          <span className={styles.cap}>{t('side.note')}</span>
        </div>
      </div>
      {menu}
    </div>
  );
}
