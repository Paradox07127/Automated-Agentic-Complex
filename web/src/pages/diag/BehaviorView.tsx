// 诊断 › 行为决策: her state and her behavior decisions on one time axis.
import { useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { localMidnight } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { DAY } from '../../domain/units';
import { useDemo } from '../../shell/demo';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { Btn, ErrBar, Spinner } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { failure, readHistory, readState, resetState } from '../character/api';
import { appNow } from '../../bridge/clock';
import { useFeedback } from '../../shell/feedback';
import { RUNTIME_DOWN, useHostCharacter } from '../../features/character/useHostCharacter';
import { BEAT_LIMIT, readBeats } from './beats';
import { Behavior, type Range } from './Behavior';
import { RestartAgentd } from './Overview';
import { confirmOf, useDiagActions } from './useDiagActions';
import { readSupervisor } from './useDiag';
import styles from './Behavior.module.css';
import { useAgentdConnection } from '../../data/agentdConnection';

const startOf = (range: Range, now: number) => (range === 'today' ? localMidnight(now) : now - DAY);

export function BehaviorView({ tabs }: { tabs: ReactNode }) {
  const { t } = useTranslation(['diag', 'common']);
  const { state, demo } = useDemo();
  const fb = useFeedback();
  const qc = useQueryClient();
  const [range, setRange] = useState<Range>('today');
  // Page clock of the last state read: where the curves stop when agentd goes away.
  const [readAt, setReadAt] = useState<number>();
  const cs = useQuery({
    queryKey: ['character', 'state'],
    queryFn: async () => {
      const s = await readState();
      setReadAt(appNow());
      return s;
    },
  });
  const log = useQuery({ queryKey: ['character', 'history', '24h'], queryFn: () => readHistory('24h', appNow()) });
  const beats = useQuery({ queryKey: ['character', 'beats', range], queryFn: () => readBeats(startOf(range, appNow())) });
  // The chart's end moves when a read comes back, not on every redraw: a redraw then rewrites none of the chart.
  const reads = [cs, log, beats].map((q) => `${q.dataUpdatedAt}:${q.errorUpdatedAt}`).join();
  const now = useMemo(() => appNow(), [reads, range]);
  const conn = useAgentdConnection();
  const host = useHostCharacter(getBridge().capabilities.avatar);
  const sup = useQuery({ queryKey: ['diag', 'supervisor'], queryFn: () => readSupervisor(qc), staleTime: Number.POSITIVE_INFINITY });
  const { restart } = useDiagActions(now, fb.toast, sup.data ?? null);

  const avatarState = demo === 'offline' ? 'stopped' : host.avatar?.state;
  const offline = avatarState != null && RUNTIME_DOWN.has(avatarState);
  const disconnected = conn.data === 'offline' || [cs.error, log.error].some((e) => e != null && failure(e).kind === 'offline');
  const readError = [beats.error, log.error].find((e) => e != null && failure(e).kind !== 'offline');
  const reread = () => {
    if (beats.isError) void beats.refetch();
    if (log.isError) void log.refetch();
  };
  const stateError = state === 'error' || (cs.isError && !disconnected);
  const none = state === 'empty' || cs.data === null;
  // A failed first read shows its error bar; the chart still draws what the other reads brought.
  const charState = state === 'loading' ? undefined : none || (cs.isError && cs.data === undefined) ? null : cs.data;
  const t0 = startOf(range, now);
  const askRestart = () => {
    const c = confirmOf('agentd');
    fb.ask({ title: c.title, note: c.note, danger: c.danger, confirmLabel: c.label, onConfirm: () => restart('agentd') });
  };

  const reset = () => {
    const s = cs.data;
    if (!s) return;
    resetState(s).then(
      (fresh) => {
        qc.setQueryData(['character', 'state'], fresh);
        void qc.invalidateQueries({ queryKey: ['character', 'history'] });
        fb.toast(t('behavior.reset.done'));
      },
      (e: unknown) => {
        const f = failure(e);
        if (f.kind === 'conflict') void cs.refetch();
        fb.toast(f.kind === 'other' ? t('behavior.reset.failed', { why: f.text }) : f.text, { severity: 'danger' });
      },
    );
  };
  const ask = () =>
    fb.ask({
      title: t('behavior.reset.title'),
      note: t('behavior.reset.note'),
      danger: true,
      confirmLabel: t('behavior.reset.confirm'),
      children: (
        <ul className={styles.list}>
          <li>
            <Trans t={t} i18nKey="behavior.reset.history" count={log.data?.length ?? 0} components={{ b: <b /> }} />
          </li>
          <li>
            <Trans t={t} i18nKey="behavior.reset.causes" count={cs.data?.causes.length ?? 0} components={{ b: <b /> }} />
          </li>
          <li className={styles.keep}>{t('behavior.reset.keep')}</li>
        </ul>
      ),
      onConfirm: reset,
    });
  const resetWhy = disconnected ? t('shared.agentdGone') : !cs.data || none ? t('behavior.reset.nothing') : undefined;

  return (
    <div className={styles.page} data-page="diag" data-tab="behavior">
      {fb.node}
      <PageHeaderSlot
        tabs={tabs}
        right={
          state === 'loading' || cs.isPending ? (
            <span className={styles.lamp} role="status">
              <Spinner label={t('common:status.loading')} />
              {t('common:status.loading')}
            </span>
          ) : (
            <span className={styles.lamp}>
              <StatusLamp state={disconnected ? 'broken' : 'ok'} label={disconnected ? t('shared.agentdGone') : t('common:status.connected')} />
              {readAt != null && (
                <span data-fold="1">
                  <Trans t={t} i18nKey={disconnected ? 'behavior.stoppedAt' : 'behavior.readAt'} values={{ time: formatClock(readAt, { seconds: true }) }} components={{ b: <b /> }} />
                </span>
              )}
            </span>
          )
        }
      />
      <BottomBarSlot
        actions={
          <Btn icon="refresh" disabled={resetWhy != null} disabledReason={resetWhy} onClick={ask}>
            {t('behavior.reset.button')}
          </Btn>
        }
      />
      {(stateError || disconnected || readError != null) && (
        <div className={styles.bars}>
          {stateError && (
            <ErrBar
              message={t('behavior.stateFailed', { why: cs.error ? failure(cs.error).text : t('behavior.hostNotResponding') })}
              {...(readAt != null ? { staleAt: readAt } : {})}
              onRetry={() => void cs.refetch()}
            />
          )}
          {disconnected && (
            <ErrBar
              message={readAt != null ? t('behavior.disconnectedAt', { time: formatClock(readAt) }) : t('behavior.disconnectedBefore')}
              tone="warning"
              extra={<RestartAgentd onClick={askRestart} />}
            />
          )}
          {readError != null && <ErrBar message={failure(readError).text} onRetry={reread} />}
        </div>
      )}
      <Behavior
        state={charState}
        log={none ? [] : (log.data ?? [])}
        beats={beats.data}
        capped={(beats.data?.length ?? 0) >= BEAT_LIMIT ? BEAT_LIMIT : null}
        range={range}
        onRange={setRange}
        t0={t0}
        now={now}
        stoppedAt={disconnected ? readAt : undefined}
        offline={offline}
      />
    </div>
  );
}
