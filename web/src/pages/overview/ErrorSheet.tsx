import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { toCanonical } from '../../domain/ids';
import { secToMs } from '../../domain/units';
import type { WireBriefError } from '../../domain/wire';
import { useDevMode } from '../../shell/devMode';
import { Btn, Region, Row, Sheet } from '../../ui';
import { reasonText } from './events';
import type { Go, NavTarget } from './nav';
import s from './ErrorSheet.module.css';

/** The day's 异常, the very `/brief/day` errors the block counts, newest first: a row opens its task, else its turn in
 *  诊断 › 对话轮次; a task's row with a trace also opens that trace. A coding session has nowhere to open. */
export function ErrorSheet({ errors, isToday, go, onClose }: { errors: WireBriefError[] | undefined; isToday: boolean; go: Go; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const dev = useDevMode();
  return (
    <Sheet open title={t('errors.title')} width={480} onClose={onClose}>
      <Region q={{ status: errors ? 'success' : 'pending', data: errors && [...errors].sort((a, b) => b.at - a.at) }} what={t('errors.title')} reserve={{ rows: 3 }} empty={{ text: t(isToday ? 'errors.emptyToday' : 'errors.emptyDay') }}>
        {(list) => (
          <div className={s.rows}>
            {list.map((e) => {
              const kind = t(`errors.kind.${e.kind}`);
              const untitled = t(`errors.untitled.${e.kind}`);
              const trace = e.trace_id ?? e.turn_id;
              const open: NavTarget | null = e.task_id ? { page: 'tasks', sel: toCanonical(e.task_id) } : dev && trace ? { page: 'diag', tab: 'turns', turn: trace } : null;
              return (
                <div key={`${e.kind}:${e.id}:${e.at}`} className={s.er}>
                  <Row
                    height="compact"
                    category={e.task_id ? 'mission' : 'neutral'}
                    title={e.title ?? untitled}
                    sub={
                      <>
                        <span className="num">{formatClock(secToMs(e.at))}</span> │ {kind}
                        {e.reason && ` │ ${reasonText(e.reason, dev)}`}
                      </>
                    }
                    data-err
                    disabled={!open}
                    onClick={() => open && go(open)}
                  />
                  {dev && e.task_id && trace && (
                    <Btn size="sm" variant="text" onClick={() => go({ page: 'diag', tab: 'turns', turn: trace })}>
                      {t('common:nav.chatTurns')} ›
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Region>
    </Sheet>
  );
}
