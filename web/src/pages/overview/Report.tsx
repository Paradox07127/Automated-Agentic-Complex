import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { writeSettings } from '../../data/settings';
import { explain, saveRefused } from '../../domain/errorText';
import { tKey } from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Region, Sheet } from '../../ui';
import { StatPanel } from '../../ui/game';
import { BriefHealth } from './BriefHealth';
import { BriefList } from './BriefList';
import { useBriefs, type Brief } from './useBriefs';
import { dayStart, md, shift } from './stats';
import s from './Stats.module.css';

const ot = (key: string, opts?: Record<string, unknown>) => tKey(`overview:obs.${key}`, opts);

/** In the report's place while 每日简报 is off: what it does, and the key that turns it on. */
function ObsOff() {
  const client = useQueryClient();
  // Pressed, it stays busy until the backend has restarted with it, which draws the report instead.
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    const refused = await writeSettings(client, { [pluginKey('daily_brief')]: true }).then((r) => r.error && saveRefused(r), (e: unknown) => explain(e).text);
    if (!refused) return;
    setBusy(false);
    toast(refused, { severity: 'danger' });
  };
  return (
    <StatPanel title={ot('what')} nav="obs">
      <div className={s.list}>
        <div className={s.off} role="note">
          <span>{ot('off')}</span>
          <Btn size="sm" variant="ghost" loading={busy} onClick={() => void turnOn()}>
            {ot('turnOn')}
          </Btn>
        </div>
      </div>
    </StatPanel>
  );
}

/** The parts of a report, each under its name; the headline and the projects come first, without one. */
export function BriefText({ brief }: { brief: Brief }) {
  const parts = [
    [null, [brief.headline, ...brief.projects.map((p) => (p.project ? `${p.project} │ ${p.summary}` : p.summary))]],
    ['open', brief.open_loops],
    ['suggestions', brief.suggestions],
  ] as const;
  return parts.map(
    ([key, lines]) =>
      lines.length > 0 && (
        <div key={key} className={s.obs}>
          {key && <h4>{ot(key)}</h4>}
          <ul>
            {lines.map((line, i) => (
              <li key={i} data-selectable="">
                {unmasked(line)}
              </li>
            ))}
          </ul>
        </div>
      ),
  );
}

interface PanelProps {
  title: string;
  period: 'daily' | 'weekly';
  /** The report's own date: a weekly's is its Monday. */
  date: string | undefined;
  briefs: ReturnType<typeof useBriefs>;
  empty: Parameters<typeof Region>[0]['empty'];
}

function ReportPanel({ title, period, date, briefs: b, empty }: PanelProps) {
  const [all, setAll] = useState(false);
  const r = b.reports.find((x) => x.period === period && x.date === date);
  return (
    <StatPanel
      title={title}
      nav="obs"
      right={
        <Btn size="sm" variant="text" onClick={() => setAll(true)}>
          {ot('full')}
        </Btn>
      }
    >
      <Region q={b.list} what={ot('what')} reserve={{ rows: 2 }} isEmpty={() => !r} empty={empty}>
        {() => <div className={s.list}>{r && <BriefText brief={r} />}</div>}
      </Region>
      {!r && <BriefHealth attempts={b.list.data?.attempts.filter((a) => a.period === period && a.date === date)} onRetry={b.generate} />}
      {all && (
        <Sheet open title={ot('all')} width={480} onClose={() => setAll(false)}>
          <BriefList />
        </Sheet>
      )}
    </StatPanel>
  );
}

function DayReportOn({ date, isToday }: { date: string; isToday: boolean }) {
  const b = useBriefs();
  const of = isToday ? shift(date, -1) : date;
  const minute = b.list.data?.settings.minute ?? 9 * 60;
  const due = new Date(dayStart(shift(of, 1))).setMinutes(minute);
  return <ReportPanel title={ot('title', { date: md(of) })} period="daily" date={of} briefs={b} empty={{ text: Date.now() < due ? ot('pending', { time: formatClock(due) }) : ot('empty') }} />;
}

/** The report of the shown day, or of yesterday on today, which agentd writes the next day at the brief time. */
export function DayReport(p: { date: string; isToday: boolean }) {
  return usePlugins().daily_brief ? <DayReportOn {...p} /> : <ObsOff />;
}

function WeekReportOn({ from, to }: { from: string; to: string }) {
  const b = useBriefs();
  const r = b.reports.find((x) => x.period === 'weekly' && x.date <= to && shift(x.date, 6) >= from);
  const off = b.list.data?.settings.weekly === false;
  return (
    <ReportPanel
      title={r ? ot('week', { from: md(r.date), to: md(shift(r.date, 6)) }) : ot('weekNone')}
      period="weekly"
      date={r?.date}
      briefs={b}
      empty={{
        text: ot(off ? 'weekOff' : 'weekEmpty'),
        ...(off && {
          action: (
            <Btn size="sm" variant="ghost" onClick={() => navigate(switchRoute('daily_brief'))}>
              {tKey('common:actions.turnOnInSettings')}
            </Btn>
          ),
        }),
      }}
    />
  );
}

/** The newest weekly report with a day in the shown range. */
export function WeekReport(p: { from: string; to: string }) {
  return usePlugins().daily_brief ? <WeekReportOn {...p} /> : <ObsOff />;
}
