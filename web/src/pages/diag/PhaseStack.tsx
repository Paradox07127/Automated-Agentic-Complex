import { useTranslation } from 'react-i18next';
import { formatMs, type TurnNow } from '../../domain';
import styles from './State.module.css';

/** Current turn phases as a stacked bar with 2 px gaps; the running phase carries the cursor. */
export function PhaseStack({ turn }: { turn: TurnNow }) {
  const { t } = useTranslation(['diag', 'charts']);
  const p = turn.phases_ms;
  return (
    <span className={styles.f21} role="img" aria-label={t('state.phases', { phases: p.map((x) => `${x.label} ${formatMs(x.ms)}`).join(t('charts:sep.clause')) })}>
      <span className={styles.f21Bar}>
        {p.map((x) => (
          <i
            key={x.key}
            data-cur={x.key === turn.phase || undefined}
            style={{ flexGrow: x.ms }}
            title={x.key === turn.phase ? t('state.phaseTitleCur', { phase: x.label, ms: formatMs(x.ms) }) : `${x.label} │ ${formatMs(x.ms)}`}
          />
        ))}
      </span>
      <span className={styles.f21Lab}>
        {p.map((x) => (
          <span key={x.key} data-cur={x.key === turn.phase || undefined}>
            {x.label} <span className="num">{formatMs(x.ms)}</span>
            {x.key === turn.phase && t('state.phaseCur')}
          </span>
        ))}
      </span>
    </span>
  );
}
