// 简报「时间」页签（屏幕感知开着才挂载）：每小时在电脑前的分钟数、暂停和提醒，读数栏，这一天的时间线，截图配额或外发前遮蔽、她开口你回了两条胶囊，应用占比和网站。
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HourArea } from '../../charts';
import { useDiagState } from '../../data/diag';
import { formatClock } from '../../domain';
import { useDemo } from '../../shell/demo';
import { hoursMinutes, ITEMS } from './briefDay';
import type { BriefTabProps } from './briefTabs';
import { DayTimeline, EpisodeSheet } from './DayTimeline';
import { Bars, Big, dayClock, Panel } from './HerTab';
import { useGo, useNow } from './nav';
import her from './HerTab.module.css';
import st from './TimeTab.module.css';
import type { TimelineEntry } from './today';
import { useOverview } from './useOverview';
import { useToday } from './useToday';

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

/** Capsule meter of the game's power page: `ratio` 0–1 fills it, `children` is the readout. */
function Pill({ icon, label, ratio, children }: { icon: ReactNode; label: string; ratio: number; children: ReactNode }) {
  const pct = Math.round(Math.min(1, ratio) * 100);
  return (
    <div className={st.pill} role="meter" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      {icon}
      <span>{label}</span>
      <span className={st.bar} aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
      <span className={st.n}>{children}</span>
    </div>
  );
}

const glyph = (d: string) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} fillRule="evenodd" />
  </svg>
);

/** Fallback for standalone TimeTab mounts (e.g. unit tests) that do not pass `dayTimeline`. */
function DayLineSelf({ date, partial }: { date: string; partial: boolean }) {
  const { demo, state, still } = useDemo();
  const ov = useOverview(demo, state);
  const now = useNow(ov.data.now, still);
  const today = useToday(ov, demo, state, date, now);
  return <DayLine date={date} partial={partial} dayTimeline={{ q: today.timeline, summaries: today.summaries, now }} />;
}

/** The day's timeline: an episode opens its sheet here, a coding session on the briefing's 今日, a conversation in the chat. */
function DayLine({ date, partial, dayTimeline }: { date: string; partial: boolean; dayTimeline?: BriefTabProps['dayTimeline'] }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const go = useGo();
  const [ep, setEp] = useState<string | null>(null);
  if (!dayTimeline) return <DayLineSelf date={date} partial={partial} />;
  const open = (e: TimelineEntry) => {
    if (e.open.ep) setEp(`${e.open.ep}@${date}`);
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

export function TimeTab({ day, dayTimeline }: BriefTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { items, focus, her: said } = day;
  const { hour, now } = dayClock(day);
  const diag = useDiagState({ enabled: items.shot.enabled, select: (d) => d.budget?.screenshots?.limit ?? null });
  // Daily screenshot limit; null until /diag/state is read or when agentd sends no budget.
  const limit = diag.data ?? null;
  // Masking has no limit: its capsule reads against the 7-day average, full at or above it.
  return (
    <div className={her.view}>
      <section className={her.power} data-theme="dark" aria-label={ITEMS.fg.name}>
        <div className={her.chart}>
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
        </div>
        <div className={her.side}>
          <Big lead v={dur(items.fg.today)} k={ITEMS.fg.name} />
          <Big v={dur(focus.away_min)} k={t('time.away')} />
          <Big v={focus.longest ? dur(focus.longest.minutes) : '—'} k={focus.longest ? t('time.longestFrom', { time: formatClock(focus.longest.start * 1000) }) : t('time.longest')} />
        </div>
      </section>
      <DayLine date={day.date} partial={day.partial} dayTimeline={dayTimeline} />
      <div className={st.pills}>
        {items.shot.enabled ? (
          <Pill icon={glyph('M2 2h7v3H5v4H2zM15 2h7v7h-3V5h-4zM2 15h3v4h4v3H2zM19 15h3v7h-7v-3h4zM9 9h6v6H9z')} label={t('time.shotQuota')} ratio={limit ? items.shot.today / limit : 0}>
            {items.shot.today}
            <small>{` ${limit == null ? t('time.shots', { count: items.shot.today }) : t('time.shotsOf', { limit, count: limit })}`}</small>
          </Pill>
        ) : (
          <Pill icon={glyph('M2 5h20v14H2zM5 8v8h14V8zM7 10h10v4H7z')} label={ITEMS.mask.name} ratio={items.mask.today / Math.max(1, items.mask.today, items.mask.avg7 ?? 0)}>
            {items.mask.today}
            <small>{` ${t('time.maskSub', { count: items.mask.today, avg: items.mask.avg7 ?? '—' })}`}</small>
          </Pill>
        )}
        <Pill icon={glyph('M3 3h18v13H10l-5 4v-4H3z')} label={t('time.replied')} ratio={said.said.self ? said.said.replied / said.said.self : 0}>
          {said.said.replied}
          <small>{` ${t('time.repliedOf', { count: said.said.self })}`}</small>
        </Pill>
      </div>
      <div className={focus.sites.length ? st.two : undefined}>
        <Panel tag={t('time.apps')}>
          <div className={st.comp} role="img" aria-label={t('time.appsAria', { list: focus.apps.map((a) => `${a.name} ${t('time.minutes', { count: Math.round(a.minutes * 10) / 10 })}`).join(t('listComma')) })}>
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
    </div>
  );
}
