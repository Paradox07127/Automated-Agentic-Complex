import { InfoTip } from '../../ui';
import styles from './GuideCard.module.css';

interface GuideCardProps {
  title: string;
  lead?: string;
  /** The rest of the lead, behind its ⓘ. */
  info?: string;
  /** What to watch out for, in yellow under the lead, and the rest of it behind its ⓘ. */
  caution?: { text: string; info: string };
}

/** The step's head beside its content: the guide's TitleTxt / DecoLine01 / ContentTxt. */
export function GuideCard({ title, lead, info, caution }: GuideCardProps) {
  return (
    <aside className={styles.card} data-g="text">
      <h1 className={styles.h1} data-g="title">
        {title}
      </h1>
      <span className={styles.rule} data-g="rule" aria-hidden="true">
        <i data-g="ruleLine" />
      </span>
      {lead && (
        <p className={styles.lead}>
          {lead}
          {info && <InfoTip>{info}</InfoTip>}
        </p>
      )}
      {caution && (
        <p className={styles.caution}>
          {caution.text}
          <InfoTip>{caution.info}</InfoTip>
        </p>
      )}
    </aside>
  );
}
