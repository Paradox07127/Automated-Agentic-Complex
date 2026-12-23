import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import styles from './GuideCard.module.css';

interface GuideCardProps {
  /** The step's number, drawn large and faint behind the title; 0 while the guide reads. */
  n: number;
  title: string;
  lead?: string;
  /** What to watch out for, in yellow under the lead. */
  caution?: string;
}

/** The step's head beside its content: the guide's IndexTxt / TitleTxt / DecoLine01 / ContentTxt. */
export function GuideCard({ n, title, lead, caution }: GuideCardProps) {
  return (
    <aside className={styles.card} data-g="text">
      <span className={styles.ghost} data-g="index" aria-hidden="true">
        {pad2(n)}
      </span>
      <h1 className={styles.h1} data-g="title">
        {title}
      </h1>
      <span className={styles.rule} data-g="rule" aria-hidden="true">
        <i data-g="ruleLine" />
      </span>
      {lead && <p className={styles.lead}>{lead}</p>}
      {caution && <p className={styles.caution}>{caution}</p>}
    </aside>
  );
}
