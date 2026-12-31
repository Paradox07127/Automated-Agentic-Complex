import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { useDiagContext } from '../../data/diag';
import { TASK_KEY } from '../../data/accessReset';
import { activityLabel, CORRECTABLE_ACTIVITIES } from '../../domain';
import { Btn, KV, type KVProps, Menu, ReadIssue } from '../../ui';
import { nowOf, readTask } from '../../features/observe/data';
import { useActions } from '../../features/observe/useActions';
import styles from './Cols.module.css';

/** No event marks a new guess or context item, nor a task that is over or may no longer be read. */
const POLL_MS = 30_000;

/** What she takes the user to be doing now, each line with its way to put it right; nothing while she takes nothing. */
export function NowGuess() {
  const { t } = useTranslation(['observe', 'common']);
  const act = useActions();
  const now = useDiagContext({ refetchInterval: POLL_MS, select: nowOf }).data;
  const task = useQuery({ queryKey: TASK_KEY, queryFn: readTask, refetchInterval: POLL_MS });
  const guess = task.data;
  const activity = now?.activity;
  const clearable = now?.items.filter((i) => i.clearable) ?? [];
  const items: KVProps['items'] = [];
  if (activity)
    items.push({
      key: t('now.guess'),
      value: <span>{activity.label}</span>,
      end: (
        <Menu
          icon="tune"
          label={t('now.correct')}
          align="right"
          items={[
            { kind: 'head', label: t('now.correctHead') },
            ...CORRECTABLE_ACTIVITIES.filter((k) => k !== activity.code).map((k) => ({ kind: 'item' as const, label: activityLabel(k), onSelect: () => act.correct(k, activityLabel(k)) })),
            ...(activity.corrected ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: t('now.undoCorrect'), onSelect: () => act.correct(null, '') }] : []),
          ]}
        />
      ),
    });
  if (guess)
    items.push({
      key: t('now.task'),
      value: <span title={t('now.until', { time: formatClock(guess.expiresAt) })}>{guess.task}</span>,
      end: (
        <Btn size="sm" onClick={() => act.rejectGuess(guess)}>
          {t('now.deny')}
        </Btn>
      ),
    });
  if (clearable.length > 0)
    items.push({
      key: t('now.ctx'),
      value: <span>{clearable.map((i) => i.label).join(' │ ')}</span>,
      end: (
        <Btn size="sm" onClick={() => act.clearItems(clearable.map((i) => i.type))}>
          {t('common:actions.clear')}
        </Btn>
      ),
    });
  return (
    <>
      <ReadIssue q={task} what={t('now.task')} />
      {items.length > 0 && (
        <>
          <h3 className={styles.now}>{t('now.title')}</h3>
          <KV items={items} />
        </>
      )}
    </>
  );
}
