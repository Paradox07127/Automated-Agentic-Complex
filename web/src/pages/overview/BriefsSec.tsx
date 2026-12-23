import { useCallback, useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, ErrBar, Fold, Region, Row, Sheet, Skel, timeText } from '../../ui';
import { briefError, dateLabel, NOT_WRITTEN, periodName, useBrief, useBriefs, type Brief, type BriefStatus } from './useBriefs';
import s from './Briefs.module.css';
import { BriefHealth } from './BriefHealth';
import { isOne } from '../../features/observe/data';

const STATE = {
  completed: 'observe:briefs.state.completed',
  queued: 'observe:briefs.state.queued',
  running: 'observe:briefs.state.running',
  scheduled: 'observe:briefs.state.scheduled',
  empty: 'observe:briefs.state.empty',
  interrupted: 'observe:briefs.state.interrupted',
  cancelled: 'common:status.canceled',
  dismissed: 'observe:briefs.state.dismissed',
  disabled: 'observe:briefs.state.disabled',
  invalidated: 'observe:briefs.state.invalidated',
} as const;
const WRITING = ['queued', 'running'];
const SOURCES = ['timeline_summary', 'episode', 'work_event'] as const;

const stateName = (state: string) => (Object.hasOwn(STATE, state) ? i18next.t(STATE[state as keyof typeof STATE]) : i18next.t('observe:briefs.otherState'));

interface Item {
  text: string;
  /** The way out of a problem, or the reason for a step. */
  sub?: string;
  evidence?: Brief['observed_details'][number]['evidence'];
}

function Part({ title, items }: { title: string; items: Item[] }) {
  const { t } = useTranslation('observe');
  if (items.length === 0) return null;
  return (
    <div>
      <div className={s.eb}>{title}</div>
      <ul className={s.items}>
        {items.map((x, i) => (
          <li key={i} className={s.item}>
            <span className={s.text} data-selectable="">
              {unmasked(x.text)}
            </span>
            {x.sub && (
              <span className={s.sub} data-selectable="">
                {x.sub}
              </span>
            )}
            {x.evidence && (
              <ul className={s.ev}>
                {x.evidence.map((r, k) => {
                  const kind = r.source_id.split(':')[0] ?? '';
                  return (
                    <li key={k}>
                      <span className={s.cap}>{t(isOne(SOURCES, kind) ? `briefs.source.${kind}` : 'briefs.sourceOther')}</span>
                      <span className={s.quote} data-selectable="">
                        {t('briefs.quote', { quote: r.quote })}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function BriefBody({ b }: { b: BriefStatus }) {
  const { t } = useTranslation('observe');
  if (b.state !== 'completed') return <p className={s.cap}>{stateName(b.state)}</p>;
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
      <Part title={t('briefs.details')} items={(b.observed_details ?? []).map((x) => ({ text: x.detail, evidence: x.evidence }))} />
      <Part title={t('briefs.problems')} items={(b.recurring_problems ?? []).map((x) => ({ text: x.problem, sub: t('briefs.fix', { text: unmasked(x.optimization) }), evidence: x.evidence }))} />
      <Part title={t('briefs.steps')} items={(b.next_steps ?? []).map((x) => ({ text: x.action, sub: t('briefs.why', { text: unmasked(x.reason) }), evidence: x.evidence }))} />
      <Part title={t('briefs.unknowns')} items={(b.unknowns ?? []).map((text) => ({ text }))} />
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
      toast(t('briefs.actionFailed', { reason: briefError(e) }), { severity: 'danger' });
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

export function BriefsSec({ no }: { no: string }) {
  const { t } = useTranslation('observe');
  const sensing = usePlugins().screen_awareness;
  // The report 立即生成 asked for, until it has ended; `said` is the feed's last word on each since the click, which can come before the answer to it.
  const [asked, setAsked] = useState<string | null>(null);
  const [said, setSaid] = useState<Readonly<Record<string, string>>>({});
  const b = useBriefs(useCallback((id: string, state: string) => setSaid((s) => ({ ...s, [id]: state })), []));
  const [open, setOpen] = useState<string | null>(null);
  const shown = open != null && b.reports.some((r) => r.id === open) ? open : null;
  const [busy, setBusy] = useState(false);
  const writing = b.list.data?.attempts.find((a) => a.id === asked && WRITING.includes(a.state));
  const hour = timeText(b.list.data?.settings.minute ?? 9 * 60);
  useEffect(() => {
    const state = asked && said[asked];
    if (!state || WRITING.includes(state)) return;
    if (state === 'completed') toast(t('briefs.written'));
    if (state === 'empty') toast(t('briefs.nothingToWrite', { hour }), { severity: 'warning' });
    setAsked(null);
  }, [asked, said, hour, t]);
  const generate = async () => {
    setBusy(true);
    setSaid({});
    try {
      const { id, state } = await b.generate();
      if (state === 'scheduled') {
        setAsked(id);
        toast(t('briefs.started'));
      } else toast(state === 'completed' ? t('briefs.written') : stateName(state), NOT_WRITTEN.includes(state) ? { severity: 'danger' } : {});
    } catch (e) {
      toast(t('briefs.generateFailed', { reason: briefError(e) }), { severity: 'danger' });
    } finally {
      setBusy(false);
    }
  };
  const failed = ['daily', 'weekly'].some((period) => NOT_WRITTEN.includes(b.list.data?.attempts.find((a) => a.period === period)?.state ?? ''));
  return (
    <Fold
      id="briefs"
      variant="head"
      label={t('briefs.report')}
      head={{ no }}
      defaultOpen
      autoOpen={b.list.status === 'error' || failed}
      {...(b.list.data !== undefined ? { count: b.reports.length } : {})}
      right={
        <Btn size="sm" variant="text" loading={busy} onClick={() => void generate()}>
          {t('briefs.generate')}
        </Btn>
      }
    >
      <Region q={b.list} what={t('briefs.report')} reserve={{ rows: 2 }} isEmpty={() => b.reports.length === 0 && !writing} {...(b.list.data ? { empty: { text: t(sensing ? 'briefs.emptyOn' : 'briefs.empty', { hour }) } } : {})}>
        {() => (
          <ul className={s.rows}>
            {writing && (
              <li>
                <Row height="compact" title={`${periodName(writing.period)} │ ${dateLabel(writing.period, writing.date)}`} right={<span className={s.cap}>{stateName(writing.state)}</span>} />
              </li>
            )}
            {b.reports.map((r) => (
              <li key={r.id}>
                <Row height="compact" title={`${periodName(r.period)} │ ${dateLabel(r.period, r.date)}`} right={<span className={s.cap}>{stateName(r.state)}</span>} onClick={() => setOpen(r.id)} />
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
