import { useTranslation } from 'react-i18next';
import { Menu, type MenuItem } from '../../ui';
import styles from './DlgHead.module.css';

/** What she is doing in this topic, written after the topic's name. */
export type HeadState = 'speaking' | 'thinking' | 'waiting' | 'idle';

/** The friend-chat bar's watermark: two figures in faint line work, the front one filled, the one behind outlined. */
function Figures() {
  return (
    <svg viewBox="0 0 112 56" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="3">
        <circle cx="80" cy="17" r="10" />
        <path d="M60 56v-6a20 17 0 0 1 40 0v6" />
      </g>
      <g fill="currentColor">
        <circle cx="50" cy="21" r="11" />
        <path d="M28 56v-4a22 18 0 0 1 44 0v4z" />
      </g>
    </svg>
  );
}

const LABEL = { speaking: 'chat:head.speaking', thinking: 'common:status.thinking', waiting: 'common:status.awaitingAnswer', idle: 'common:status.idle' } as const;

/** The dialog's title strip, as the game's friend chat draws it: a grey bar with the topic's name and her state where the game puts the signature,
 * a faint line drawing of figures on a dot grid, the end cap with the topic's menu, and three short colour bars under its right end. */
export function DlgHead({ title, state, menu }: { title: string; state: HeadState; menu: MenuItem[] }) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <div className={styles.wrap} data-g="head">
      <div className={styles.hd}>
        <i className={styles.slash} aria-hidden="true" />
        <span className={styles.name}>
          <b className={styles.who} title={title}>
            {title}
          </b>
          <span className={styles.state} data-head-state={state}>
            {t(LABEL[state])}
          </span>
        </span>
        <span className={styles.band} aria-hidden="true">
          <Figures />
        </span>
        <span className={styles.cap}>
          <Menu label={t('topics.manage', { title })} icon="more" align="right" items={menu} />
        </span>
      </div>
      <span className={styles.tri} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}
