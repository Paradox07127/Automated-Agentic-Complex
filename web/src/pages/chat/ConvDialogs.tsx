import { useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Conversation } from '../../domain';
import { Btn, Icon, OverlayPortal, useOverlayFocus } from '../../ui';
import { Face } from './CharTabs';
import type { ChatCharacter } from './useChatData';
import styles from './ConvDialogs.module.css';

/** The white paper card over the whole window (prototype .swap): Esc or a click beside it closes it. */
function PaperCard(p: { title: string; warn?: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <OverlayPortal>
      <PaperBody {...p} />
    </OverlayPortal>
  );
}

function PaperBody({ title, warn, onClose, children }: { title: string; warn?: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(panel, onClose);
  const head = useId();
  return (
    <div className={styles.back} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} className={styles.card} data-warn={warn || undefined} data-theme="light" role="dialog" aria-modal="true" aria-labelledby={head} tabIndex={-1} onKeyDown={trap}>
        <h4 id={head} className={styles.h}>
          {title}
        </h4>
        {children}
      </div>
    </div>
  );
}

export function DeleteCard({ conv, onClose, onArchive, onDelete }: { conv: Conversation | null; onClose: () => void; onArchive: (c: Conversation) => void; onDelete: (c: Conversation) => void }) {
  const { t } = useTranslation(['chat', 'common']);
  if (!conv) return null;
  const pick = (f: (c: Conversation) => void) => () => {
    onClose();
    f(conv);
  };
  return (
    <PaperCard title={t('dialogs.deleteTitle', { title: conv.title })} warn onClose={onClose}>
      <p className={styles.p}>{`${t('dialogs.deleteBody', { count: conv.turn_count })}${conv.archived ? '' : t('dialogs.deleteHint')}`}</p>
      <div className={styles.row}>
        <Btn size="sm" variant="secondary" onClick={onClose}>
          {t('common:actions.cancel')}
        </Btn>
        {!conv.archived && (
          <Btn size="sm" variant="ghost" onClick={pick(onArchive)}>
            {t('dialogs.archiveInstead')}
          </Btn>
        )}
        <Btn size="sm" variant="danger" icon="g-delete" onClick={pick(onDelete)}>
          {t('common:actions.delete')}
        </Btn>
      </div>
    </PaperCard>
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
    <PaperCard title={t('dialogs.swapTitle', { name: who.name })} onClose={() => onPick(false)}>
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
      <p className={styles.p}>{`${t('dialogs.swapAway', { name: who.name })}${from ? t('dialogs.swapFrom', { name: from.name }) : ''}${text ? t('dialogs.swapSend', { name: who.name }) : ''}`}</p>
      <div className={styles.row}>
        <Btn size="sm" variant="secondary" onClick={() => onPick(false)}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn size="sm" variant="primary" icon="g-switch" onClick={() => onPick(true)}>
          {text ? t('dialogs.switchAndSend') : t('dialogs.switch')}
        </Btn>
      </div>
    </PaperCard>
  );
}
