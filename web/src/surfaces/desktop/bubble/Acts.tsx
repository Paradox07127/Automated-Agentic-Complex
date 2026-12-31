import { useTranslation } from 'react-i18next';
import { Btn, IconBtn, type IconName } from '../../../ui';
import { CloseKey } from '../../../ui/game';
import styles from './Bubble.module.css';

/** The votes 有用 and 少说点 post as POST /feedback `value`. */
export type Vote = 'useful' | 'less';

const VOTES: { value: Vote; icon: IconName }[] = [
  { value: 'useful', icon: 'thumbup' },
  { value: 'less', icon: 'thumbdown' },
];

export interface ActsProps {
  onReply: () => void;
  /** 有用 and 少说点, for a thought or a line she said on her own: the vote already sent for it; null hides them. */
  vote: { sent: Vote | null; send: (value: Vote) => void } | null;
  /** 停止, while her foreground turn thinks or streams or her voice plays; null hides it. */
  onStop: (() => void) | null;
  /** ✕, last in the row, for a line in no card with a head. */
  onClose?: (() => void) | null | undefined;
}

/** 停止, beside 回复 or alone while she thinks. */
export function StopAct({ onStop }: { onStop: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <Btn variant="secondary" size="sm" onClick={onStop}>
      {t('common:actions.stop')}
    </Btn>
  );
}

/** ✕ at the right end of a card's head. */
export function CloseAct({ onClose, label }: { onClose: () => void; label?: string }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <span className={styles.x} data-region="">
      <CloseKey box={{ width: 22, height: 22 }} label={label ?? t('common:actions.close')} onClick={onClose} />
    </span>
  );
}

/** `win`: 回复 is the window's wide key, and all stand in its foot. */
export function Acts({ onReply, vote, onStop, onClose, win }: ActsProps & { win?: boolean }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const keys = (
    <>
      <Btn variant="secondary" size={win ? 'md' : 'sm'} minWidth={win ? 180 : undefined} tail={win ? 'send' : false} onClick={onReply}>{t('bubble.reply')}</Btn>
      {onStop && <StopAct onStop={onStop} />}
      {vote &&
        VOTES.map(({ value, icon }) => {
          const label = t(`bubble.vote.${value}`);
          return (
            <IconBtn key={value} icon={icon} shape="round" label={vote.sent === value ? t('bubble.vote.sent', { label }) : label}
              disabled={vote.sent != null} pressed={vote.sent === value} onClick={() => vote.send(value)} />
          );
        })}
      {onClose && <IconBtn icon="close" shape="round" label={t('common:actions.close')} onClick={onClose} />}
    </>
  );
  return win ? keys : <div className={styles.acts}>{keys}</div>;
}
