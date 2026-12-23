import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, Fold, Region, Row, Sheet, timeText } from '../../ui';
import { briefError, dateLabel, periodName, useBriefs, type Brief } from './useBriefs';
import s from './Briefs.module.css';
import { BriefHealth } from './BriefHealth';

const STATE = {
  running: 'observe:briefs.state.running',
  empty: 'observe:briefs.state.empty',
  dismissed: 'observe:briefs.state.dismissed',
  disabled: 'observe:briefs.state.disabled',
} as const;

const stateName = (state: string) => (Object.hasOwn(STATE, state) ? i18next.t(STATE[state as keyof typeof STATE]) : i18next.t('observe:briefs.otherState'));

const titleOf = (r: { period: string; date: string }) => `${periodName(r.period)} │ ${dateLabel(r.period, r.date)}`;

function Part({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <div className={s.eb}>{title}</div>
      <ul className={s.items}>
        {items.map((text, i) => (
          <li key={i} className={s.text} data-selectable="">
            {unmasked(text)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function BriefSheet({ brief, onClose, onDismiss }: { brief: Brief | undefined; onClose: () => void; onDismiss: (id: string) => Promise<void> }) {
  const { t } = useTranslation('observe');
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    if (!brief) return;
    setBusy(true);
    try {
      await onDismiss(brief.id);
      toast(t('briefs.hidden'));
      onClose();
    } catch (e) {
      toast(t('briefs.actionFailed', { reason: briefError(e) }), { severity: 'danger' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet open={brief != null} title={t('briefs.report')} width={480} onClose={onClose}>
      {brief && (
        <div className={s.sheet}>
          <p className={s.cap}>{titleOf(brief)}</p>
          <p className={s.text} data-selectable="">
            {unmasked(brief.headline)}
          </p>
          {brief.projects.map((p, i) => (
            <Part key={i} title={p.project || t('briefs.report')} items={[p.summary]} />
          ))}
          <Part title={t('briefs.open')} items={brief.open_loops} />
          <Part title={t('briefs.suggestions')} items={brief.suggestions} />
          {brief.suggestions.length > 0 && <p className={s.cap}>{t('briefs.disclaimer')}</p>}
          <div>
            <Btn size="sm" variant="ghost" loading={busy} onClick={() => void dismiss()}>
              {t('briefs.dismiss')}
            </Btn>
          </div>
        </div>
      )}
    </Sheet>
  );
}

export function BriefsSec({ no }: { no: string }) {
  const { t } = useTranslation('observe');
  const sensing = usePlugins().screen_awareness;
  const b = useBriefs();
  // The report 立即生成 asked for, until it is listed as written or failed.
  const [asked, setAsked] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attempts = b.list.data?.attempts;
  const writing = attempts?.find((a) => a.state === 'running');
  const hour = timeText(b.list.data?.settings.minute ?? 9 * 60);
  const written = b.reports.some((r) => r.id === asked);
  const failed = attempts?.some((a) => a.state === 'failed') ?? false;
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
                <Row height="compact" title={titleOf(writing)} right={<span className={s.cap}>{stateName(writing.state)}</span>} />
              </li>
            )}
            {b.reports.map((r) => (
              <li key={r.id}>
                <Row height="compact" title={titleOf(r)} onClick={() => setOpen(r.id)} />
              </li>
            ))}
          </ul>
        )}
      </Region>
      <BriefHealth attempts={attempts} onRetry={b.generate} />
      <BriefSheet brief={b.reports.find((r) => r.id === open)} onClose={() => setOpen(null)} onDismiss={b.dismiss} />
    </Fold>
  );
}
