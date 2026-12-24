import { useTranslation } from 'react-i18next';
import type { Conversation } from '../../domain';
import { Confirm } from '../../shell/feedback';
import { Btn, CharacterArt, Icon } from '../../ui';
import type { ChatCharacter } from './useChatData';
import styles from './ConvDialogs.module.css';

export function DeleteCard({ conv, busy, onClose, onArchive, onDelete }: { conv: Conversation | null; busy: boolean; onClose: () => void; onArchive: (c: Conversation) => void; onDelete: (c: Conversation) => void }) {
  const { t } = useTranslation(['chat', 'common']);
  if (!conv) return null;
  const pick = (f: (c: Conversation) => void) => () => {
    onClose();
    f(conv);
  };
  return (
    <Confirm
      danger
      tail="del"
      title={t('dialogs.deleteTitle', { title: conv.title })}
      note={`${t('dialogs.deleteBody', { count: conv.turn_count })}${conv.archived ? '' : t('dialogs.deleteHint')}`}
      confirmLabel={t('common:actions.delete')}
      off={busy ? t('manage.busyDelete') : null}
      extra={
        !conv.archived && (
          <Btn variant="ghost" disabled={busy && conv.active} disabledReason={t('manage.busyArchive')} onClick={pick(onArchive)}>
            {t('dialogs.archiveInstead')}
          </Btn>
        )
      }
      onCancel={onClose}
      onConfirm={pick(onDelete)}
    />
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
    <Confirm title={t('dialogs.swapTitle', { name: who.name })} confirmLabel={text ? t('dialogs.switchAndSend') : t('dialogs.switch')} onCancel={() => onPick(false)} onConfirm={() => onPick(true)}>
      <div className={styles.body}>
        <div className={styles.who2} aria-hidden="true">
          {from && (
            <>
              <CharacterArt src={from.head} name={from.name} kind="head" shape="round" w={46} h={46} />
              <Icon name="chev" size={16} />
            </>
          )}
          <CharacterArt src={who.head} name={who.name} kind="head" shape="round" w={46} h={46} />
        </div>
        {text && <q className={styles.q}>{text}</q>}
        <p>{`${t('dialogs.swapAway', { name: who.name })}${from ? t('dialogs.swapFrom', { name: from.name }) : ''}${text ? t('dialogs.swapSend', { name: who.name }) : ''}`}</p>
      </div>
    </Confirm>
  );
}
