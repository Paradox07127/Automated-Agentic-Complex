// 简报「当日动态」页签：一张主卡（照游戏电能报告：左边每小时发言叠精力和心情，右边读数），下面今天的话和一张排行（动作、触发原因、她替你动手或她在桌面上、你碰她，分段切换）。
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { appNow } from '../../bridge/clock';
import { HourArea } from '../../charts';
import { gameClips } from '../../design/gameClips.generated';
import { formatClock } from '../../domain';
import i18next, { tKey } from '../../i18n';
import { Btn, useGameClip } from '../../ui';
import { GameSeg } from '../../ui/game';
import { Sec } from './Brief';
import { hoursMinutes, ITEMS, type BriefCount, type BriefDay } from './briefDay';
import type { BriefTabProps } from './briefTabs';
import { useGo } from './nav';
import st from './HerTab.module.css';

/** Unix seconds → hour of `day` (0–24, fractional); `now` only while the day is still running. */
export function dayClock(day: BriefDay): { hour: (t: number) => number; now: number | undefined } {
  const day0 = new Date(`${day.date}T00:00:00`).getTime() / 1000;
  const hour = (t: number) => (t - day0) / 3600;
  return { hour, now: day.partial ? hour(appNow() / 1000) : undefined };
}

/** A section of the briefing's rows; `sub` and `act` at its head's right. */
export function Panel({ tag, count, sub, act, children }: { tag: string; count?: number; sub?: ReactNode; act?: ReactNode; children: ReactNode }) {
  return (
    <Sec
      title={tag}
      count={count}
      right={
        (sub || act) && (
          <>
            {sub && <span className={st.sub}>{sub}</span>}
            {act}
          </>
        )
      }
    >
      {children}
    </Sec>
  );
}

/** The game's report card: a dark title plate, the plot left, the hatched readout block right, a twill band under it. */
export function Power({ title, chart, children }: { title: string; chart: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  // prtsIn's big card: the board slides in from the left as the tab opens.
  useGameClip(gameClips.prtsIn, ref, { autoplay: true });
  return (
    <section ref={ref} className={st.power} data-theme="dark" data-depth="" data-g="bigCard" aria-label={title}>
      <h3 className={st.plate}>{title}</h3>
      <div className={st.chart}>{chart}</div>
      <div className={st.side}>{children}</div>
    </section>
  );
}

/** One big figure of the readout block: yellow for the lead figure (today's or the current one), ink for the rest. */
export function Big({ v, k, lead, act }: { v: ReactNode; k: string; lead?: boolean; act?: ReactNode }) {
  return (
    <div className={`${st.big} ${lead ? st.lead : ''}`}>
      <span className={st.v}>{v}</span>
      <span className={st.k}>
        <i className={st.warn} aria-hidden="true" />
        {k}
        {act}
      </span>
    </div>
  );
}

/** Ranked rows (the game's 030 rows): the whole label, a well with its bar, the figure; one ink for every ranking. */
export function Bars({ rows, label }: { rows: Array<{ key: string; label: string; value: number; readout: string }>; label: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className={st.bars} data-theme="dark" role="img" aria-label={i18next.t('overview:her.barsAria', { label, rows: rows.map((r) => `${r.label} ${r.readout}`).join(i18next.t('overview:listComma')) })}>
      {rows.map((r) => (
        <li key={r.key}>
          <span title={r.label}>{r.label}</span>
          <span className={st.well}>
            <i style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <b>{r.readout}</b>
        </li>
      ))}
    </ol>
  );
}

const TOUCH = ['pat', 'pinch', 'drag', 'wheel'] as const;

type BarRow = { key: string; label: string; value: number; readout: string };

const counted = (list: BriefCount[]): BarRow[] => list.map((c) => ({ key: c.key, label: c.label, value: c.count, readout: i18next.t('overview:her.times', { count: c.count }) }));

type Rank = 'motions' | 'why' | 'work' | 'touch';

export function HerTab({ day }: BriefTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const go = useGo();
  const [rank, setRank] = useState<Rank>('motions');
  const { items, her } = day;
  const isToday = day.partial;
  const { hour, now } = dayClock(day);
  const hours = items.line.hours ?? [];
  const tools = her.tools;
  const run = hoursMinutes(tools.run_minutes);
  const actBtn = (text: string, onClick: () => void) => (
    <Btn size="sm" variant="text" onClick={onClick}>
      {text} ›
    </Btn>
  );
  // 工具执行 with 派发任务与定时任务 on, else what she did on the desktop.
  const work = tools.enabled
    ? { name: t('her.tools'), seg: t('her.rank.tools'), sub: t('her.toolsSub', { files: tools.files_changed, h: run.h, m: run.m < 10 ? `0${run.m}` : run.m, asked: tools.asked }), rows: counted(tools.by_name) }
    : { name: t('her.desk'), seg: t('her.rank.desk'), sub: undefined, rows: her.desk.map((d) => ({ key: d.key, label: d.label, value: d.minutes ?? d.count, readout: d.minutes == null ? t('her.times', { count: d.count }) : `${Math.round(d.minutes)} m` })) };
  const ranks: Record<Rank, { name: string; seg: string; sub: string | undefined; rows: BarRow[] }> = {
    motions: { name: t('her.topMotions'), seg: t('her.rank.motions'), sub: undefined, rows: counted(her.motions) },
    // The total is 主动发言's, the lines she said; the reasons rank those same lines.
    why: { name: t('her.why'), seg: t('her.rank.why'), sub: t('her.whySub', { total: her.said.self, replied: her.said.replied }), rows: counted(her.why.map((c) => ({ ...c, label: i18next.exists(`overview:her.trigger.${c.key}`) ? tKey(`overview:her.trigger.${c.key}`) : c.label }))) },
    work,
    touch: { name: ITEMS.touch.name, seg: t('her.rank.touch'), sub: undefined, rows: counted(TOUCH.map((k) => ({ key: k, label: t(`her.touch.${k}`), count: her.touch[k] }))) },
  };
  const shown = ranks[rank];
  return (
    <div className={st.view}>
      <Power
        title={t('her.aria')}
        chart={
          <HourArea
            label={t('her.chartLabel')}
            name={t('her.chartName')}
            unit={t('her.chartUnit')}
            hours={hours}
            max={Math.ceil(Math.max(10, ...hours) / 10) * 10}
            now={now}
            lineRange={[-0.4, 1]}
            lines={[
              { id: 'energy', label: t('her.energy'), pts: her.mood.map(([t, e]) => [hour(t), e]) },
              { id: 'mood', label: t('her.mood'), dash: true, pts: her.mood.map(([t, , v]) => [hour(t), v]) },
            ]}
            tip={(v) => t('her.tip', { count: v })}
          />
        }
      >
        <Big
          lead
          v={
            <>
              {items.line.today}
              <small>{t('her.lineUnit', { count: items.line.today })}</small>
            </>
          }
          k={t('her.chartName')}
        />
        {items.voice.enabled ? (
          <Big
            v={
              <>
                {Math.round(items.voice.today / 60)}
                <small>m</small>
              </>
            }
            k={ITEMS.voice.name}
          />
        ) : (
          <Big
            v={
              <>
                {items.touch.today}
                <small>{t('her.timesUnit', { count: items.touch.today })}</small>
              </>
            }
            k={ITEMS.touch.name}
          />
        )}
        <Big
          v={
            <>
              {items.motion.today}
              <small>{t('her.timesUnit', { count: items.motion.today })}</small>
            </>
          }
          k={t('common:nav.motions')}
        />
        <Big
          v={
            <>
              {items.mem.today}
              <small>{t('her.memUnit', { count: items.mem.today })}</small>
            </>
          }
          k={ITEMS.mem.name}
          act={actBtn(t('links.mem'), () => go({ page: 'memory', view: 'about' }))}
        />
      </Power>
      <div className={st.gridA}>
        <Panel tag={t(isToday ? 'her.linesToday' : 'her.linesDay')} count={her.lines.length} act={actBtn(t('her.allInChat'), () => go({ page: 'chat' }))}>
          <ul className={st.lines} data-theme="dark">
            {her.lines.map((l) => (
              <li key={`${l.kind}${l.at}`}>
                <p>{l.text}</p>
                <footer>
                  <span className={st.kind} data-kind={l.kind}>
                    {t(`her.kind.${l.kind}`)}
                  </span>
                  <span className={st.num}>{formatClock(l.at * 1000)}</span>
                  <span>{t(`her.note.${l.kind}`)}</span>
                </footer>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel
          tag={t('her.rank.title')}
          act={<GameSeg size="compact" label={t('her.rank.title')} value={rank} options={(Object.keys(ranks) as Rank[]).map((k) => ({ value: k, label: ranks[k].seg }))} onChange={(v) => setRank(v as Rank)} />}
        >
          <section className={st.rank} aria-label={shown.name}>
            {shown.sub && <p className={st.sub}>{shown.sub}</p>}
            <Bars label={shown.name} rows={shown.rows} />
          </section>
        </Panel>
      </div>
    </div>
  );
}
