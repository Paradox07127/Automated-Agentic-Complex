import { useTranslation } from 'react-i18next';
import { Pill } from '../../ui';
import { MicroLabel } from '../../ui/game';
import { pad2 } from './copy';
import styles from './GuideCard.module.css';

export interface GuideCardProps {
  /** The step's number, drawn hollow and large; 0 while the guide reads. */
  n: number;
  /** Micro English after「Step 02 / 03」. */
  en?: string;
  title: string;
  lead?: string;
  /** skip: 可跳过; none while the guide reads. */
  tag?: 'skip';
}

/** The step card beside the media frame: the guide's IndexTxt / TitleTxt / DecoLine01 + 02 / ContentTxt, and 可跳过. */
export function GuideCard({ n, en, title, lead, tag }: GuideCardProps) {
  const { t } = useTranslation('onboarding');
  return (
    <aside className={styles.card} data-g="text">
      <span className={styles.ghost} data-g="index" aria-hidden="true">
        {pad2(n)}
      </span>
      {en && (
        <span className={styles.mi} aria-hidden="true">
          <MicroLabel>{`Step ${pad2(n)} / 04 / ${en}`}</MicroLabel>
          <span className={styles.rec}>SET</span>
        </span>
      )}
      <h1 className={styles.h1} data-g="title">
        {title}
      </h1>
      <span className={styles.rule} data-g="rule" aria-hidden="true">
        <i data-g="ruleLine" />
        <b data-g="ruleLine2" />
      </span>
      {lead && <p className={styles.lead}>{lead}</p>}
      {tag && (
        <span className={styles.tag}>
          <Pill tone="paper" size="lg">
            {t('card.optional')}
          </Pill>
        </span>
      )}
    </aside>
  );
}
