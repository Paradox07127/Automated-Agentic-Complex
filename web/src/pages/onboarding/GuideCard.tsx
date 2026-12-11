import { pad2 } from '../../domain/time';
import styles from './GuideCard.module.css';

interface GuideCardProps {
  /** The step's number, drawn hollow and large; 0 while the guide reads. */
  n: number;
  title: string;
  lead?: string;
}

/** The step card beside the media frame: the guide's IndexTxt / TitleTxt / DecoLine01 + 02 / ContentTxt. */
export function GuideCard({ n, title, lead }: GuideCardProps) {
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
        <b data-g="ruleLine2" />
      </span>
      {lead && <p className={styles.lead}>{lead}</p>}
    </aside>
  );
}
