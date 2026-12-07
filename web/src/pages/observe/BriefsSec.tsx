import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { Btn, ErrBar, Fold, Region, Sheet, Skel, timeText } from '../../ui';
import { briefError, useBrief, useBriefs, type Brief, type BriefStatus } from './useBriefs';
import s from './Briefs.module.css';
import { BriefHealth } from './BriefHealth';

const PERIODS = ['daily', 'weekly'] as const;
const STATE = {
  completed: 'observe:briefs.state.completed',
  queued: 'observe:briefs.state.queued',
  running: 'observe:briefs.state.running',
  scheduled: 'observe:briefs.state.scheduled',
  empty: 'observe:briefs.state.empty',
  interrupted: 'observe:briefs.state.interrupted',
  cancelled: 'common:status.canceled',
  dismissed: 'observe:briefs.state.dismissed',
} as const;
const SOURCES = ['segment', 'episode', 'work_event'] as const;

const isOne = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);
/** 日报 / 周报, or 简报 for a period this list does not know. */
const periodName = (period: string) => (isOne(PERIODS, period) ? i18next.t(`observe:briefs.period.${period}`) : i18next.t('observe:briefs.report'));
const stateName = (state: string, other: string) => (Object.hasOwn(STATE, state) ? i18next.t(STATE[state as keyof typeof STATE]) : other);

/** `2026-10-28` as 10月28日; a weekly's date is its Monday. */
function dateLabel(period: string, date: string): string {
  const [, m = 0, d = 0] = date.split('-').map(Number);
  return i18next.t(period === 'weekly' ? 'observe:briefs.week' : 'observe:briefs.date', { month: m, day: d });
}

type Ev = Brief['observed_details'][number]['evidence'];

function Evidence({ refs }: { refs: Ev }) {
  const { t } = useTranslation('observe');
  return (
    <ul className={s.ev}>
      {refs.map((r, i) => {
        const kind = r.source_id.split(':')[0] ?? '';
        return (
          <li key={i}>
            <span className={s.cap}>{isOne(SOURCES, kind) ? t(`briefs.source.${kind}`) : t('briefs.sourceOther')}</span>
            <span className={s.quote} data-selectable="">
              {t('briefs.quote', { quote: r.quote })}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className={s.eb}>{title}</div>
      <ul className={s.items}>{children}</ul>
    </div>
  );
}

/** The report as agentd returned it: plain text and its quoted evidence, no links. */
function BriefBody({ b }: { b: BriefStatus }) {
  const { t } = useTranslation('observe');
  if (b.state !== 'completed') return <p className={s.cap}>{stateName(b.state, t('briefs.unreadable'))}</p>;
  const details = b.observed_details ?? [];
  const problems = b.recurring_problems ?? [];
  const steps = b.next_steps ?? [];
  const unknowns = b.unknowns ?? [];
  return (
    <div className={s.body}>
      <p className={s.cap}>
        <Trans
          t={t}
          i18nKey="briefs.caption"
          count={b.coverage?.source_count ?? 0}
          values={{ period: periodName(b.period ?? ''), date: dateLabel(b.period ?? '', b.date ?? '') }}
          components={{ num: <span className="num" /> }}
        />
      </p>
      {details.length > 0 && (
        <Part title={t('briefs.details')}>
          {details.map((x, i) => (
            <li key={i} className={s.item}>
              <span className={s.text} data-selectable="">
                {x.detail}
              </span>
              <Evidence refs={x.evidence} />
            </li>
          ))}
        </Part>
      )}
      {problems.length > 0 && (
        <Part title={t('briefs.problems')}>
          {problems.map((x, i) => (
            <li key={i} className={s.item}>
              <span className={s.text} data-selectable="">
                {x.problem}
              </span>
              <span className={s.sub} data-selectable="">
                {t('briefs.fix', { text: x.optimization })}
              </span>
              <Evidence refs={x.evidence} />
            </li>
          ))}
        </Part>
      )}
      {steps.length > 0 && (
        <Part title={t('briefs.steps')}>
          {steps.map((x, i) => (
            <li key={i} className={s.item}>
              <span className={s.text} data-selectable="">
                {x.action}
              </span>
              <span className={s.sub} data-selectable="">
                {t('briefs.why', { text: x.reason })}
              </span>
              <Evidence refs={x.evidence} />
            </li>
          ))}
        </Part>
      )}
      {unknowns.length > 0 && (
        <Part title={t('briefs.unknowns')}>
          {unknowns.map((x, i) => (
            <li key={i} className={s.item}>
              <span className={s.text} data-selectable="">
                {x}
              </span>
            </li>
          ))}
        </Part>
      )}
      <p className={s.cap}>{t('briefs.disclaimer')}</p>
    </div>
  );
}

function BriefSheet({ id, onClose, onDismiss }: { id: string | null; onClose: () => void; onDismiss: (id: string) => Promise<void> }) {
  const { t } = useTranslation('observe');
  const q = useBrief(id);
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    if (!id) return;
    setBusy(true);
    try {
      await onDismiss(id);
      toast(t('briefs.hidden'));
      onClose();
    } catch (e) {
      toast(t('briefs.actionFailed', { reason: briefError(e) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet open={id != null} title={t('briefs.report')} width={480} onClose={onClose}>
      <div className={s.sheet}>
        {q.isError ? <ErrBar message={briefError(q.error)} onRetry={() => void q.refetch()} /> : q.data ? <BriefBody b={q.data} /> : <Skel rows={5} />}
        <div>
          <Btn size="sm" variant="ghost" loading={busy} onClick={() => void dismiss()}>
            {t('briefs.dismiss')}
          </Btn>
        </div>
      </div>
    </Sheet>
  );
}

/** 简报（/observation/briefs）：角色根据观察写的日报和周报，新的在前。 */
export function BriefsSec({ no }: { no: string }) {
  const { t } = useTranslation('observe');
  const b = useBriefs();
  const [open, setOpen] = useState<string | null>(null);
  // A report agentd no longer lists closes its sheet.
  const shown = open != null && b.reports.some((r) => r.id === open) ? open : null;
  const [busy, setBusy] = useState(false);
  const hour = timeText(b.settings?.minute ?? 9 * 60);
  const generate = async () => {
    setBusy(true);
    try {
      await b.generate();
      toast(t('briefs.started'));
    } catch (e) {
      toast(t('briefs.generateFailed', { reason: briefError(e) }));
    } finally {
      setBusy(false);
    }
  };
  // BriefHealth shows the latest daily and weekly attempt when it failed.
  const failed = ['daily', 'weekly'].some((period) => ['failed', 'interrupted'].includes(b.list.data?.attempts?.find((a) => a.period === period)?.state ?? ''));
  return (
    <Fold
      id="briefs"
      variant="head"
      label={t('briefs.report')}
      head={{ no }}
      defaultOpen
      autoOpen={b.list.status === 'error' || failed}
      right={
        <>
          {b.list.data !== undefined && <span className={`${s.cap} num`}>{t('briefs.count', { count: b.reports.length })}</span>}
          <Btn size="sm" variant="text" loading={busy} onClick={() => void generate()}>
            {t('briefs.generate')}
          </Btn>
        </>
      }
    >
      <Region q={b.list} what={t('briefs.report')} reserve={{ rows: 2 }} isEmpty={() => b.reports.length === 0} empty={{ text: t('briefs.empty', { hour }) }}>
        {() => (
          <ul className={s.rows}>
            {b.reports.map((r) => (
              <li key={r.id}>
                <button type="button" className={s.row} onClick={() => setOpen(r.id)}>
                  <span className={s.rowT}>
                    {periodName(r.period)} │ {dateLabel(r.period, r.date)}
                  </span>
                  <span className={s.cap}>{stateName(r.state, t('briefs.otherState'))}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Region>
      <BriefHealth attempts={b.list.data?.attempts} onRetry={b.generate} />
      <BriefSheet id={shown} onClose={() => setOpen(null)} onDismiss={b.dismiss} />
    </Fold>
  );
}
