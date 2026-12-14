// 简报「时间」页签（屏幕感知开着才挂载）：主卡是每小时在电脑前的分钟数、暂停和提醒，下面三条泳道和它共用一根横轴，右边读数；
// 再下是截图配额或外发前遮蔽、她开口你回了两行，应用占比和网站，最后是这一天的时间线明细。
import { useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HourArea } from '../../charts';
import { useDiagState } from '../../data/diag';
import { formatClock, type Session } from '../../domain';
import { LoadBar } from '../../ui/game';
import { hoursMinutes, ITEMS } from './briefDay';
import type { BriefTabProps } from './briefTabs';
import { DayTimeline, EpisodeSheet, SOURCE } from './DayTimeline';
import { Bars, Big, dayClock, Panel, Power } from './HerTab';
import { useGo } from './nav';
import st from './TimeTab.module.css';
import type { TimelineEntry, TodaySource } from './today';

/** The day's timeline, lifted from OverviewPage so TimeTab reuses its overview & today queries. */
export type DayTimelineLift = Pick<ComponentProps<typeof DayTimeline>, 'q' | 'summaries' | 'now' | 'sum'> & { onJumpSession: (s: Session) => void };

const dur = (min: number) => {
  const { h, m } = hoursMinutes(min);
  return (
    <>
      {h > 0 && (
        <>
          {h}
          <small>h</small>
        </>
      )}
      {h > 0 && m < 10 ? `0${m}` : m}
      <small>m</small>
    </>
  );
};

const plain = (min: number) => {
  const { h, m } = hoursMinutes(min);
  return h > 0 ? `${h} h ${m} m` : `${m} m`;
};

// Ink ramp of the app shares, darkest first; the fifth step is the hatch.
const INK = ['var(--ef-text-1)', 'var(--ef-ink-s1)', 'var(--ef-ink-s2)', 'var(--ef-ink-s3)', 'var(--ef-hatch)', 'var(--ef-rule)'];

/** The swim lanes under the chart: foreground use, chats, then tasks and coding sessions. */
const LANE: Record<TodaySource, 'fg' | 'chat' | 'work'> = { app: 'fg', web: 'fg', chat: 'chat', claude: 'work', codex: 'work', role: 'work', own: 'work' };
const LANES = ['fg', 'chat', 'work'] as const;

/** The timeline as bars on the chart's own hour axis; each bar names its entry on hover, the list below opens it. */
function Lanes({ entries, date, now }: { entries: readonly TimelineEntry[]; date: string; now: number }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const day0 = new Date(`${date}T00:00:00`).getTime();
  const at = (ms: number) => Math.min(100, Math.max(0, ((ms - day0) / 86_400_000) * 100));
  const name = { fg: SOURCE.app.label, chat: SOURCE.chat.label, work: t('time.laneWork') };
  return (
    <div className={st.lanes}>
      {LANES.map((lane) => (
        <div key={lane} className={st.lane} data-lane={lane} aria-hidden="true">
          {entries
            .filter((e) => LANE[e.source] === lane)
            .map((e) => {
              const x0 = at(e.t0);
              const x1 = at(Math.min(e.t1, now));
              return <i key={e.id} style={{ left: `${x0}%`, width: `max(2px, ${x1 - x0}%)` }} title={`${formatClock(e.t0)}–${formatClock(e.t1)} ${e.title}`} />;
            })}
        </div>
      ))}
      <div className={st.key}>
        {LANES.map((lane) => (
          <span key={lane} data-lane={lane}>
            <i />
            {name[lane]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** A readout row of the game's power page: icon, name, a quota line (LoadBar's port款, full at `ratio` 1) when it has one, the figure. */
function Meter({ icon, label, ratio, children }: { icon: ReactNode; label: string; ratio?: number; children: ReactNode }) {
  return (
    <div className={st.pill}>
      {icon}
      <span>{label}</span>
      {ratio == null ? <span /> : <LoadBar variant="port" fraction={ratio} label={label} />}
      <span className={st.n}>{children}</span>
    </div>
  );
}

const glyph = (d: string) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} fillRule="evenodd" />
  </svg>
);

/** The day's timeline: an episode opens its sheet here, a registered coding session its terminal, an own session its task, a conversation in the chat. */
function DayLine({ date, partial, dayTimeline }: { date: string; partial: boolean; dayTimeline: DayTimelineLift }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const go = useGo();
  const [ep, setEp] = useState<string | null>(null);
  const open = (e: TimelineEntry) => {
    if (e.open.ep) setEp(`${e.open.ep}@${date}`);
    else if (e.open.session) dayTimeline.onJumpSession(e.open.session);
    else if (e.open.sel) go({ page: 'overview', sel: e.open.sel });
    else if (e.open.conv) go({ page: 'chat', conv: e.open.conv });
  };
  const [, m, d] = date.split('-').map(Number);
  return (
    <>
      <DayTimeline q={dayTimeline.q} summaries={dayTimeline.summaries} now={dayTimeline.now} sum={dayTimeline.sum} title={partial ? t('time.todayTimeline') : t('time.dayTimeline', { m: String(m), d: String(d) })} onOpen={open} />
      {ep && <EpisodeSheet ep={ep} onClose={() => setEp(null)} />}
    </>
  );
}

export function TimeTab({ day, dayTimeline }: BriefTabProps & { dayTimeline: DayTimelineLift }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { items, focus, her: said } = day;
  const { hour, now } = dayClock(day);
  const diag = useDiagState({ enabled: items.shot.enabled, select: (d) => d.budget?.screenshots?.limit ?? null });
  // Daily screenshot limit; null until /diag/state is read or when agentd sends no budget.
  const limit = diag.data ?? null;
  const entries = dayTimeline.q.data;
  // Masking has no limit: its capsule reads against the 7-day average, full at or above it.
  return (
    <div className={st.view}>
      <Power
        title={ITEMS.fg.name}
        chart={
          <>
            <HourArea
              label={t('time.chartLabel')}
              name={ITEMS.fg.name}
              unit={t('time.chartUnit')}
              hours={items.fg.hours ?? []}
              max={60}
              now={now}
              pauses={focus.pauses.map(([a, b]) => [hour(a), hour(b)])}
              marks={(items.rem.hours ?? []).flatMap((n, h) => (n ? [{ h: h + 0.5, label: t('time.remMark', { count: n }) }] : []))}
              tip={(v) => t('time.tip', { count: v })}
            />
            {entries && entries.length > 0 && <Lanes entries={entries} date={day.date} now={dayTimeline.now} />}
          </>
        }
      >
        <Big lead v={dur(items.fg.today)} k={ITEMS.fg.name} />
        <Big v={dur(focus.away_min)} k={t('time.away')} />
        <Big v={focus.longest ? dur(focus.longest.minutes) : '—'} k={focus.longest ? t('time.longestFrom', { time: formatClock(focus.longest.start * 1000) }) : t('time.longest')} />
      </Power>
      <div className={st.pills}>
        {items.shot.enabled ? (
          <Meter icon={glyph('M2 2h7v3H5v4H2zM15 2h7v7h-3V5h-4zM2 15h3v4h4v3H2zM19 15h3v7h-7v-3h4zM9 9h6v6H9z')} label={t('time.shotQuota')} ratio={limit ? items.shot.today / limit : 0}>
            {items.shot.today}
            <small>{` ${limit == null ? t('time.shots', { count: items.shot.today }) : t('time.shotsOf', { limit, count: limit })}`}</small>
          </Meter>
        ) : (
          <Meter icon={glyph('M2 5h20v14H2zM5 8v8h14V8zM7 10h10v4H7z')} label={ITEMS.mask.name} ratio={items.mask.today / Math.max(1, items.mask.today, items.mask.avg7 ?? 0)}>
            {items.mask.today}
            <small>{` ${t('time.maskSub', { count: items.mask.today, avg: items.mask.avg7 ?? '—' })}`}</small>
          </Meter>
        )}
        {/* Replies are no quota: all answered is not full, so no line. */}
        <Meter icon={glyph('M3 3h18v13H10l-5 4v-4H3z')} label={t('time.replied')}>
          {said.said.replied}
          <small>{` ${t('time.repliedOf', { count: said.said.self })}`}</small>
        </Meter>
      </div>
      <div className={focus.sites.length ? st.two : undefined}>
        <Panel tag={t('time.apps')}>
          <div className={st.comp} role="img" aria-label={t('time.appsAria', { list: focus.apps.map((a) => `${a.name} ${t('time.minutes', { count: Math.round(a.minutes) })}`).join(t('listComma')) })}>
            {focus.apps.map((a, i) => (
              <i key={a.name} style={{ flex: a.minutes, background: INK[i] }} title={`${a.name} ${plain(a.minutes)}`} />
            ))}
          </div>
          <ul className={st.apps}>
            {focus.apps.map((a, i) => (
              <li key={a.name}>
                <i style={{ background: INK[i] }} />
                <span title={a.name}>{a.name}</span>
                <b>{plain(a.minutes)}</b>
              </li>
            ))}
          </ul>
        </Panel>
        {focus.sites.length > 0 && (
          <Panel tag={t('time.sites')}>
            <Bars label={t('time.sites')} rows={focus.sites.map((s) => ({ key: s.host, label: s.host, value: s.minutes, readout: plain(s.minutes) }))} />
          </Panel>
        )}
      </div>
      <DayLine date={day.date} partial={day.partial} dayTimeline={dayTimeline} />
    </div>
  );
}
