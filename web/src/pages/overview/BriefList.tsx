import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, Region, Row, timeText } from '../../ui';
import { ExpandRow } from '../../ui/game';
import { briefError, dateLabel, periodName, useBriefs, type Brief } from './useBriefs';
import s from './Briefs.module.css';
import { BriefHealth } from './BriefHealth';
import { BriefText } from './Report';

const STATE = {
  running: 'observe:briefs.state.running',
  empty: 'observe:briefs.state.empty',
  dismissed: 'observe:briefs.state.dismissed',
  disabled: 'observe:briefs.state.disabled',
} as const;

const stateName = (state: string) => (Object.hasOwn(STATE, state) ? i18next.t(STATE[state as keyof typeof STATE]) : i18next.t('observe:briefs.otherState'));

const titleOf = (r: { period: string; date: string }) => `${periodName(r.period)} │ ${dateLabel(r.period, r.date)}`;

/** One report: its period and date, opened into its text. */
function BriefRow({ brief, open, onOpen, onDismiss }: { brief: Brief; open: boolean; onOpen: (open: boolean) => void; onDismiss: (id: string) => Promise<void> }) {
  const { t } = useTranslation('observe');
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    setBusy(true);
    try {
      await onDismiss(brief.id);
      toast(t('briefs.hidden'));
    } catch (e) {
      toast(t('briefs.actionFailed', { reason: briefError(e) }), { severity: 'danger' });
      setBusy(false);
    }
  };
  return (
    <ExpandRow
      open={open}
      onToggle={onOpen}
      body={
        <div className={s.body}>
          <BriefText brief={brief} />
          {brief.suggestions.length > 0 && <p className={s.cap}>{t('briefs.disclaimer')}</p>}
          <Btn size="sm" variant="ghost" loading={busy} onClick={() => void dismiss()}>
            {t('briefs.dismiss')}
          </Btn>
        </div>
      }
    >
      <b className={s.name}>{titleOf(brief)}</b>
    </ExpandRow>
  );
}

/** Every daily and weekly report, the newest one open. */
export function BriefList() {
  const { t } = useTranslation('observe');
  const sensing = usePlugins().screen_awareness;
  const b = useBriefs();
  // The report 立即生成 asked for, until it is listed as written or failed.
  const [asked, setAsked] = useState<string | null>(null);
  // Undefined until a row is pressed: the newest is open.
  const [picked, setPicked] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const attempts = b.list.data?.attempts;
  const writing = attempts?.find((a) => a.state === 'running');
  const hour = timeText(b.list.data?.settings.minute ?? 9 * 60);
  const written = b.reports.some((r) => r.id === asked);
  const over = written || (attempts?.some((a) => a.id === asked && a.state === 'failed') ?? false);
  useEffect(() => {
    if (!over) return;
    if (written) toast(t('briefs.written'));
    setAsked(null);
  }, [over, written, t]);
  const generate = async () => {
    setBusy(true);
    try {
      const { id, state } = await b.generate();
      if (state === 'running') {
        toast(t('briefs.started'));
        setAsked(id);
      } else if (state === 'empty') toast(t('briefs.nothingToWrite'), { severity: 'warning' });
      else toast(state === 'completed' ? t('briefs.written') : stateName(state));
    } catch (e) {
      toast(t('briefs.generateFailed', { reason: briefError(e) }), { severity: 'danger' });
    } finally {
      setBusy(false);
    }
  };
  const open = picked === undefined ? b.reports[0]?.id : picked;
  return (
    <section className={s.sheet} aria-label={t('briefs.report')}>
      <Btn size="sm" variant="secondary" loading={busy} onClick={() => void generate()}>
        {t('briefs.generate')}
      </Btn>
      <Region q={b.list} what={t('briefs.report')} reserve={{ rows: 2 }} isEmpty={() => b.reports.length === 0 && !writing} {...(b.list.data ? { empty: { text: t(sensing ? 'briefs.emptyOn' : 'briefs.empty', { hour }) } } : {})}>
        {() => (
          <div className={s.rows}>
            {writing && <Row height="compact" title={titleOf(writing)} right={<span className={s.cap}>{stateName(writing.state)}</span>} />}
            {b.reports.map((r) => (
              <BriefRow key={r.id} brief={r} open={r.id === open} onOpen={(on) => setPicked(on ? r.id : null)} onDismiss={b.dismiss} />
            ))}
          </div>
        )}
      </Region>
      <BriefHealth attempts={attempts} onRetry={b.generate} />
    </section>
  );
}
