import { useTranslation } from 'react-i18next';
import { Menu, type MenuItem } from '../../ui';
import styles from './DlgHead.module.css';

/** What she is doing in this topic, drawn in the strip's cyan block. */
export type HeadState = 'speaking' | 'thinking' | 'waiting' | 'idle';

/** Her figure in the block, and the sign beside it for the state. */
function Figure({ state }: { state: HeadState }) {
  return (
    <svg viewBox="0 0 96 58" aria-hidden="true">
      <g fill="var(--ef-on-accent)">
        <circle cx="30" cy="21" r="10" />
        <path d="M14 54a16 14 0 0 1 32 0z" />
      </g>
      <g fill="var(--ef-g-prts-blue)">
        <rect x="14" y="43" width="32" height="2" />
        <rect x="14" y="48" width="32" height="2" />
      </g>
      {state === 'speaking' && (
        <g fill="none" stroke="var(--ef-on-accent)" strokeWidth="3" strokeLinecap="round">
          <path d="M54 15a12 12 0 0 1 0 16" />
          <path d="M62 9a20 20 0 0 1 0 28" />
        </g>
      )}
      {state === 'thinking' && (
        <g fill="var(--ef-on-accent)">
          <circle cx="54" cy="12" r="3.5" />
          <circle cx="66" cy="12" r="3.5" />
          <circle cx="78" cy="12" r="3.5" />
        </g>
      )}
      {state === 'waiting' && (
        <g fill="var(--ef-on-accent)">
          <path d="M66 4l13 13-13 13-13-13z" />
          <rect x="64.5" y="9" width="3" height="9" fill="var(--ef-g-prts-blue)" />
          <rect x="64.5" y="20.5" width="3" height="3" fill="var(--ef-g-prts-blue)" />
        </g>
      )}
      {state === 'idle' && (
        <g fill="none" stroke="var(--ef-on-accent)" strokeWidth="3">
          <circle cx="62" cy="21" r="9" />
          <path d="M47 57v-4a15 13 0 0 1 30 0v4" />
        </g>
      )}
    </svg>
  );
}

const LABEL = { speaking: 'chat:head.speaking', thinking: 'common:status.thinking', waiting: 'common:status.awaitingAnswer', idle: 'common:status.idle' } as const;

/** The dialog's title strip, as the game's comm window draws it: a dark bar with the topic's name, a cyan block with her state, the end cap with the topic's menu, and three short colour bars under its right end. */
export function DlgHead({ title, state, menu }: { title: string; state: HeadState; menu: MenuItem[] }) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <div className={styles.wrap} data-g="head">
      <div className={styles.hd}>
        <span className={styles.who} title={title}>
          {title}
        </span>
        <span className={styles.band} role="img" aria-label={t(LABEL[state])} data-state={state}>
          <i className={styles.steps} aria-hidden="true" />
          <Figure state={state} />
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
