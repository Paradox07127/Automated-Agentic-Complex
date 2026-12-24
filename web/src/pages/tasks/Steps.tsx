// 步骤 as the mission's goal list: the finished steps merged into one dim row, the step she is on lit, the decision she
// waits on right under it, then the steps still to come. An ended task folds the list under a 步骤 head.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PlanStep } from '../../domain';
import { Fold } from '../../ui';
import styles from './Steps.module.css';

const WORD = {
  completed: 'common:status.completed',
  in_progress: 'common:status.inProgress',
  waiting: 'common:status.pending',
  failed: 'tasks:steps.failed',
  pending: 'tasks:steps.pending',
} as const satisfies Record<PlanStep['status'], string>;

interface StepsProps {
  steps: PlanStep[];
  /** Papers for the step she waits on; with none of her steps waiting they get a step of their own. */
  decision: { title: string; note: string; papers: ReactNode } | null;
  /** Ended tasks start with the whole section folded. */
  folded?: boolean;
}

export function Steps({ steps, decision, folded = false }: StepsProps) {
  const { t } = useTranslation(['tasks', 'common']);
  const waiting = steps.findIndex((s) => s.status === 'waiting');
  const at = decision ? (waiting >= 0 ? waiting : steps.findIndex((s) => s.status === 'in_progress')) : -1;
  const shown: Array<PlanStep & { wait?: boolean }> = steps.map((s, i) => (i === at ? { ...s, status: 'waiting', wait: true } : s));
  if (decision && at < 0) shown.push({ text: decision.title, status: 'waiting', since: null, wait: true });
  if (shown.length === 0) return null;
  const done = shown.filter((s) => s.status === 'completed');
  const rest = shown.filter((s) => s.status !== 'completed');
  const total = steps.length;
  const list = (
    <div className={styles.goals} data-wait={decision ? '' : undefined} role="list" aria-label={t('steps.title')}>
      {done.length > 0 && (
        <div className={styles.g} data-s="completed" role="listitem" aria-label={t(WORD.completed)} title={done.map((s) => (s.detail ? `${s.text} │ ${s.detail}` : s.text)).join('\n')}>
          {done.map((s) => s.text).join(t('steps.join'))}
          <small className={styles.at}>{t('steps.doneCount', { count: done.length })}</small>
        </div>
      )}
      {rest.map((s, i) => {
        const cur = s.wait || s.status === 'in_progress';
        const n = shown.indexOf(s) + 1;
        return (
          // The step with the papers stays mounted when the plan changes: it holds the text being typed.
          <div key={s.wait ? 'wait' : `${i}-${s.text}`} className={styles.item} data-s={s.status} data-cur={cur ? '' : undefined} role="listitem" aria-label={t(WORD[s.status])}>
            <div className={styles.g} title={s.detail ?? undefined}>
              {s.wait && decision ? t('steps.lead', { text: s.text }) : s.text}
              {s.wait && decision && <em>{decision.note}</em>}
              <small className={styles.at}>{cur && n <= total ? t('steps.at', { n, total }) : t(WORD[s.status])}</small>
            </div>
            {s.wait && decision && <div className={styles.papers}>{decision.papers}</div>}
          </div>
        );
      })}
    </div>
  );
  if (folded)
    return (
      <Fold variant="head" id="steps" label={t('steps.title')} right={total ? `${steps.filter((s) => s.status === 'completed').length} / ${total}` : undefined}>
        {list}
      </Fold>
    );
  return list;
}
