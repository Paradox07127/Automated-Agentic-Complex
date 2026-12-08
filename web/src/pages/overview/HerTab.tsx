// 简报「角色」页签：她每小时的发言叠精力和心情，今天的话、你碰她、她为什么开口，动作、新记住的事和她替你动手（或她在桌面上）。
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { appNow } from '../../bridge/clock';
import { HourArea } from '../../charts';
import { formatClock } from '../../domain';
import i18next, { tKey } from '../../i18n';
import { Btn } from '../../ui';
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

/** Dark data plate: a black tag, a rule running into a short twill, an optional action at the right. */
export function Panel({ tag, count, sub, act, className, children }: { tag: string; count?: number; sub?: ReactNode; act?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`${st.pn} ${className ?? ''}`} data-theme="dark" aria-label={tag}>
      <div className={st.ph}>
        <span className={st.tag}>
          {tag}
          {count != null && <span className={st.cnt}>[{count}]</span>}
        </span>
        <span className={st.rule} aria-hidden="true" />
        {sub && <span className={st.sub}>{sub}</span>}
        {act}
      </div>
      {children}
    </section>
  );
}

/** One big figure of the side column: yellow for the lead figure, ink for the rest. */
export function Big({ v, k, lead }: { v: ReactNode; k: string; lead?: boolean }) {
  return (
    <div className={`${st.big} ${lead ? st.lead : ''}`}>
      <span className={st.v}>{v}</span>
      <span className={st.k}>
        <i className={st.warn} aria-hidden="true" />
        {k}
      </span>
    </div>
  );
}

/** Ranked bars with the whole label, so reasons like「卡住时问要不要帮忙」are not cut. */
export function Bars({ rows, label, yellow }: { rows: Array<{ key: string; label: string; value: number; readout: string }>; label: string; yellow?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className={st.bars} role="img" aria-label={i18next.t('overview:her.barsAria', { label, rows: rows.map((r) => `${r.label} ${r.readout}`).join(i18next.t('overview:listComma')) })}>
      {rows.map((r) => (
        <li key={r.key}>
          <span title={r.label}>{r.label}</span>
          <i className={yellow ? st.y : undefined} style={{ width: `${(r.value / max) * 100}%` }} />
          <b>{r.readout}</b>
        </li>
      ))}
    </ol>
  );
}

const TOUCH: Array<{ key: keyof BriefDay['her']['touch']; d: string }> = [
  { key: 'pat', d: 'M5 12V6a1.5 1.5 0 0 1 3 0v5h1V4a1.5 1.5 0 0 1 3 0v7h1V5a1.5 1.5 0 0 1 3 0v7h1V8a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-7 7h-2a7 7 0 0 1-6-3.5L2 14l2-1.5z' },
  { key: 'pinch', d: 'M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zM8 8h2.2v3H8zM13.8 8H16v3h-2.2zM6.5 14.5l2-1 1.5 1.5 2-1.5 2 1.5 1.5-1.5 2 1-3.5 3h-4z' },
  { key: 'drag', d: 'M12 1l4 4h-3v6h6V8l4 4-4 4v-3h-6v6h3l-4 4-4-4h3v-6H5v3l-4-4 4-4v3h6V5H8z' },
  { key: 'wheel', d: 'M12 1a11 11 0 1 1 0 22 11 11 0 0 1 0-22zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z' },
];

const counted = (list: BriefCount[]) => list.map((c) => ({ key: c.key, label: c.label, value: c.count, readout: i18next.t('overview:her.times', { count: c.count }) }));

export function HerTab({ day }: BriefTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const go = useGo();
  const { items, her } = day;
  const isToday = day.partial;
  const { hour, now } = dayClock(day);
  const hours = items.line.hours ?? [];
  const why = her.why.reduce((n, c) => n + c.count, 0);
  const tools = her.tools;
  const run = hoursMinutes(tools.run_minutes);
  const actBtn = (text: string, onClick: () => void) => (
    <Btn size="sm" variant="text" onClick={onClick}>
      {text} ›
    </Btn>
  );
  return (
    <div className={st.view}>
      <section className={st.power} data-theme="dark" aria-label={t('her.aria')}>
        <div className={st.chart}>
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
        </div>
        <div className={st.side}>
          <Big
            lead
            v={
              <>
                {items.line.today}
                <small>{t('her.lineUnit', { count: items.line.today })}</small>
              </>
            }
            k={t('her.linesBig', { self: her.said.self })}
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
            k={her.motions[0] ? t('her.motionTop', { label: her.motions[0].label }) : t('common:nav.motions')}
          />
        </div>
      </section>
      <div className={st.gridA}>
        <Panel tag={t(isToday ? 'her.linesToday' : 'her.linesDay')} count={her.lines.length} act={actBtn(t('her.allInChat'), () => go({ page: 'chat' }))}>
          <ul className={st.lines}>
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
        <div className={st.col}>
          <Panel tag={ITEMS.touch.name}>
            <ul className={st.touch}>
              {TOUCH.map((x) => (
                <li key={x.key}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d={x.d} fillRule="evenodd" />
                  </svg>
                  <b className={st.num}>{her.touch[x.key]}</b>
                  <span>{t(`her.touch.${x.key}`)}</span>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel tag={t('her.why')} sub={t('her.whySub', { total: why, replied: her.said.replied })}>
            <Bars label={t('her.why')} rows={counted(her.why.map((c) => ({ ...c, label: i18next.exists(`overview:her.trigger.${c.key}`) ? tKey(`overview:her.trigger.${c.key}`) : c.label })))} />
          </Panel>
        </div>
      </div>
      <div className={st.gridC}>
        <Panel tag={t('her.topMotions')}>
          <Bars label={t('her.topMotions')} rows={counted(her.motions)} yellow />
        </Panel>
        <Panel tag={ITEMS.mem.name} act={actBtn(t('links.mem'), () => go({ page: 'memory', view: 'about' }))}>
          <Big
            lead
            v={
              <>
                {items.mem.today}
                <small>{t('her.memUnit', { count: items.mem.today })}</small>
              </>
            }
            k={t('her.memAvg', { avg: items.mem.avg7 ?? '—' })}
          />
        </Panel>
        {tools.enabled ? (
          <Panel tag={t('her.tools')}>
            <Bars label={t('her.tools')} rows={counted(tools.by_name)} />
            <p className={st.sub}>{t('her.toolsSub', { files: tools.files_changed, h: run.h, m: run.m < 10 ? `0${run.m}` : run.m, asked: tools.asked })}</p>
          </Panel>
        ) : (
          <Panel tag={t('her.desk')}>
            <Bars label={t('her.desk')} rows={her.desk.map((d) => ({ key: d.key, label: d.label, value: d.minutes ?? d.count, readout: d.minutes == null ? t('her.times', { count: d.count }) : `${Math.round(d.minutes * 10) / 10} m` }))} />
          </Panel>
        )}
      </div>
    </div>
  );
}
