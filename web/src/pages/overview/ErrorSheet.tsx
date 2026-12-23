import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { secToMs } from '../../domain/units';
import type { WireBriefError } from '../../domain/wire';
import { useDevMode } from '../../shell/devMode';
import { Btn, Region, Row, Sheet } from '../../ui';
import { errorOpen, reasonText } from './events';
import type { Go } from '../../shell/nav';
import s from './ErrorSheet.module.css';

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
              const title = e.title ?? t(`errors.untitled.${e.kind}`);
              const why = `${kind}${e.reason ? ` │ ${reasonText(e.reason, dev)}` : ''}`;
              const trace = e.trace_id ?? e.turn_id;
              const open = errorOpen(e, dev);
              return (
                <div key={`${e.kind}:${e.id}:${e.at}`} className={s.er}>
                  <Row
                    height="compact"
                    category={e.task_id ? 'mission' : 'neutral'}
                    title={title}
                    sub={
                      <>
                        <span className="num">{formatClock(secToMs(e.at))}</span> │ {why}
                      </>
                    }
                    tip={`${title} │ ${why}`}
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
