import { useTranslation } from 'react-i18next';
import type { Conversation } from '../../domain';
import { Btn, Dialog, Icon } from '../../ui';
import { Face } from './CharTabs';
import type { ChatCharacter } from './useChatData';
import styles from './ConvDialogs.module.css';

export function DeleteCard({ conv, onClose, onArchive, onDelete }: { conv: Conversation | null; onClose: () => void; onArchive: (c: Conversation) => void; onDelete: (c: Conversation) => void }) {
  const { t } = useTranslation(['chat', 'common']);
  if (!conv) return null;
  const pick = (f: (c: Conversation) => void) => () => {
    onClose();
    f(conv);
  };
  return (
    <Dialog
      open
      danger
      title={t('dialogs.deleteTitle', { title: conv.title })}
      onClose={onClose}
      footer={
        <>
          <Btn variant="secondary" tail="close" onClick={onClose}>
            {t('common:actions.cancel')}
          </Btn>
          {!conv.archived && (
            <Btn variant="ghost" onClick={pick(onArchive)}>
              {t('dialogs.archiveInstead')}
            </Btn>
          )}
          <Btn variant="danger" tail="del" onClick={pick(onDelete)}>
            {t('common:actions.delete')}
          </Btn>
        </>
      }
    >
      <p>{`${t('dialogs.deleteBody', { count: conv.turn_count })}${conv.archived ? '' : t('dialogs.deleteHint')}`}</p>
    </Dialog>
  );
}

export interface SwapAsk {
  who: ChatCharacter;
  /** The character on the desktop now, when known. */
  from: ChatCharacter | null;
  /** The line waiting to go to her; empty from her tab's menu. */
  text: string;
}

/** 换她出来: she is not on the desktop; yes brings her out (and then sends the line). */
export function SwapCard({ ask, onPick }: { ask: SwapAsk | null; onPick: (yes: boolean) => void }) {
  const { t } = useTranslation(['chat', 'common']);
  if (!ask) return null;
  const { who, from, text } = ask;
  return (
    <Dialog
      open
      title={t('dialogs.swapTitle', { name: who.name })}
      onClose={() => onPick(false)}
      footer={
        <>
          <Btn variant="secondary" tail="close" onClick={() => onPick(false)}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" onClick={() => onPick(true)}>
            {text ? t('dialogs.switchAndSend') : t('dialogs.switch')}
          </Btn>
        </>
      }
    >
      <div className={styles.body}>
        <div className={styles.who2} aria-hidden="true">
          {from && (
            <>
              <Face c={from} />
              <Icon name="g-send" size={16} />
            </>
          )}
          <Face c={who} />
        </div>
        {text && <q className={styles.q}>{text}</q>}
        <p>{`${t('dialogs.swapAway', { name: who.name })}${from ? t('dialogs.swapFrom', { name: from.name }) : ''}${text ? t('dialogs.swapSend', { name: who.name }) : ''}`}</p>
      </div>
    </Dialog>
  );
}
