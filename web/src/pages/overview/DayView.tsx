// 每日简报 │ 日：数字块，每小时柱（下面观察状态带和遮盖次数），右栏「她 | 动作 | 应用」，底部这一天发生的事。
import { useTranslation } from 'react-i18next';
import { dayKey, formatClock } from '../../domain';
import { Btn } from '../../ui';
import { secToMs } from '../../domain/units';
import i18next, { tKey } from '../../i18n';
import { STANCES, type BriefDay, type Stance } from './briefDay';
import { Tally, HourChart, type Span } from './Charts';
import { itemLanding, type DayEvent } from './events';
import type { Go } from './nav';
import { AppRows, ClipRows, Kpis, OffNote, Panel, Side, StanceRows, type Kpi, type SideTab } from './Parts';
import { hm, hourStack, md, ms, stanceBand, sum } from './stats';
import s from './Stats.module.css';

export interface DayViewProps {
  day: BriefDay;
  isToday: boolean;
  /** Each hour's mean over the 7 days before; null when there is none. */
  avg: number[] | null;
  events: DayEvent[];
  side: SideTab;
  onSide: (t: SideTab) => void;
  go: Go;
  /** 异常 opens the day's error list. */
  onErrors: () => void;
  /** 模型花费 opens 诊断 › 用量 in 开发者模式 only. */
  onCost?: (() => void) | undefined;
  /** The snapshot with the tasks, requests and reminders could not be read; `onReread` reads it again. */
  unavailable?: boolean;
  onReread?: () => void;
}

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:stats.${key}`, opts);

/** `+2` / `-1` against the day before, coloured; the 7-day mean when there is no day before. */
function versus(isToday: boolean, today: number, yesterday: number | null, avg7: number | null, fmt: (v: number) => string = String) {
  if (yesterday != null) {
    const d = today - yesterday;
    return (
      <>
        {t(isToday ? 'kpi.vsYesterday' : 'kpi.vsPrevDay')} <b className={d > 0 ? s.up : d < 0 ? s.dn : undefined}>{d > 0 ? `+${fmt(d)}` : d < 0 ? `-${fmt(-d)}` : '±0'}</b>
      </>
    );
  }
  return avg7 != null ? t('kpi.avg7', { value: fmt(avg7) }) : t('kpi.noAvg');
}

const usd = (v: number) => `$${v.toFixed(2)}`;
const round1 = (v: number) => String(+v.toFixed(1));

function kpis({ day, isToday, onErrors, onCost, go }: DayViewProps): Kpi[] {
  const it = day.items;
  const fgMin = sum(it.fg.hours ?? []);
  const her = day.her;
  const reply = her.said.total - her.said.self;
  const last = day.errors.at(-1);
  const list: Kpi[] = [
    {
      id: 'desk',
      label: t('kpi.onDesk'),
      value: her.on_desk_min == null ? '—' : hm(her.on_desk_min),
      said: her.on_desk_min == null ? t('kpi.none') : hm(her.on_desk_min),
      note: day.focus.enabled ? t('kpi.atComputer', { time: hm(fgMin) }) : t('kpi.scrOff'),
    },
    { id: 'said', label: t('kpi.said'), value: her.said.total, said: String(her.said.total), note: t('kpi.saidNote', { self: her.said.self, reply }) },
  ];
  if (it.done.enabled) list.push({ id: 'done', label: t('kpi.done'), value: it.done.today, said: String(it.done.today), note: versus(isToday, it.done.today, it.done.yesterday, it.done.avg7, round1), open: { run: () => go({ page: 'tasks', tab: 'done' }), to: t('kpi.toDone') } });
  list.push({
    id: 'err',
    label: t('kpi.err'),
    value: it.err.today,
    said: String(it.err.today),
    warn: it.err.today > 0,
    note: last ? (last.title ?? tKey(`overview:errors.untitled.${last.kind}`)) : t('kpi.errNone'),
    open: { run: onErrors, to: t('kpi.toErr') },
  });
  list.push({ id: 'mem', label: t('kpi.mem'), value: it.mem.today, said: String(it.mem.today), note: versus(isToday, it.mem.today, null, it.mem.avg7, round1), open: { run: () => go({ page: 'memory', view: 'about' }), to: t('kpi.toMem') } });
  list.push({ id: 'cost', label: t('kpi.cost'), value: usd(it.cost.today), said: usd(it.cost.today), note: versus(isToday, it.cost.today, null, it.cost.avg7, usd), ...(onCost && { open: { run: onCost, to: t('kpi.toCost') } }) });
  return list;
}

/** Where behaviours sent her, as times per stance: a sit on a window is 坐在窗口上, any walk is 走动. */
function stanceCounts(places: BriefDay['her']['places']): Partial<Record<Stance, number>> {
  const out: Partial<Record<Stance, number>> = {};
  const add = (k: Stance, n: number) => (out[k] = (out[k] ?? 0) + n);
  for (const p of places) {
    if (p.type === 'sit') add(p.target === 'window' ? 'sit_window' : 'sit', p.count);
    else if (p.type === 'climb_window_top') add('sit_window', p.count);
    else if (p.type.includes('walk')) add('walk', p.count);
  }
  return out;
}

function HourPanel({ day, avg, go }: Pick<DayViewProps, 'day' | 'avg' | 'go'>) {
  const f = day.focus;
  const day0 = new Date(`${day.date}T00:00:00`).getTime();
  const frac = (sec: number) => Math.max(0, Math.min(1, (secToMs(sec) - day0) / 86_400_000));
  const quiet: Span[] = f.quiet.map((q) => ({ kind: q.kind, a: frac(q.start), b: frac(q.end) }));
  const stack = f.enabled ? hourStack(f.categories, day.items.fg.hours ?? []) : null;
  const band = stanceBand(day.her.state_hours);
  const quietOf = (kind: 'pause' | 'meeting') => f.quiet.filter((q) => q.kind === kind);
  const masked = day.items.mask;
  const minutesOf = (key: string) => sum(stack?.rows.map((r) => r[stack.keys.indexOf(key)] ?? 0) ?? []);
  const catName = (key: string) => (i18next.exists(`overview:stats.cat.${key}`) ? t(`cat.${key}`) : key);
  const legend = (stack || band || avg) && (
    <span className={s.legend}>
      {stack?.keys.map((key, i) => (
        <span key={key}>
          <i data-seg={i} />
          {catName(key)}
          <b>{hm(minutesOf(key))}</b>
        </span>
      ))}
      {band && (
        <span className={s.legendHer}>
          {STANCES.map((k) => (
            <span key={k}>
              <i data-state={k} />
              {t(`state.${k}`)}
            </span>
          ))}
        </span>
      )}
      {avg && <span>{t('hour.avg')}</span>}
    </span>
  );
  return (
    <Panel title={t('hour.title')} right={legend}>
      {f.enabled ? (
        <HourChart hours={day.items.fg.hours ?? []} stack={stack} band={band} avg={avg} quiet={quiet} label={t('hour.table')} />
      ) : (
        <OffNote plugin="screen_awareness" what={t('hour.off')} go={go} />
      )}
      <div className={s.foot}>
        {f.enabled &&
          (['pause', 'meeting'] as const).map((kind) => (
            <span key={kind}>
              <i className={s.chip} data-kind={kind} />
              {t(`quiet.sum.${kind}`, { count: quietOf(kind).length, time: hm(sum(quietOf(kind).map((q) => (q.end - q.start) / 60))) })}
            </span>
          ))}
        {masked.enabled && (
          <span>
            {t('masked.total', { count: masked.today })}
            {day.masked.length > 0 && <em>{day.masked.map((m) => `${i18next.exists(`overview:stats.masked.kind.${m.key}`) ? t(`masked.kind.${m.key}`) : m.key} ${m.count}`).join(' │ ')}</em>}
          </span>
        )}
      </div>
    </Panel>
  );
}

function HerRows({ day }: { day: BriefDay }) {
  const her = day.her;
  const why = her.why.slice(0, 3).map((c) => `${i18next.exists(`overview:her.trigger.${c.key}`) ? tKey(`overview:her.trigger.${c.key}`) : c.label} ${c.count}`);
  const touches = (['drag', 'wheel', 'pat', 'pinch'] as const).filter((k) => her.touch[k] > 0);
  const giveWay = her.desk.find((d) => d.key === 'give_way')?.count ?? 0;
  const voice = day.items.voice;
  return (
    <>
      <StanceRows states={her.states} counts={stanceCounts(her.places)} />
      <Tally name={t('her.self')} note={why.join(' │ ')} value={t('lines', { count: her.said.self })} />
      <Tally name={t('her.reply')} note={voice.enabled && voice.today > 0 ? t('her.voice', { time: ms(voice.today) }) : ''} value={t('lines', { count: her.said.total - her.said.self })} />
      <Tally name={t('her.touch')} note={touches.map((k) => `${tKey(`overview:her.touch.${k}`)} ${her.touch[k]}`).join(' │ ')} value={t('times', { count: sum(Object.values(her.touch)) })} />
      <Tally name={t('her.giveWay')} note={t('her.giveWayNote')} value={t('times', { count: giveWay })} />
    </>
  );
}

/** `day0`: the shown day's first ms; an event from before it carries its date. */
function EventRow({ e, go, day0 }: { e: DayEvent; go: Go; day0: number }) {
  const { t: tt } = useTranslation('overview');
  const own = itemLanding(e);
  const row = (
    <div className={s.ev} data-tone={e.tone} data-kind={e.kind} data-nav-target={own ?? e.land} data-pending-row={own ? e.key.slice(4) : undefined}>
      {e.open && <button type="button" title={`${e.who} ${e.title} ${e.note}`} aria-label={tt('stats.events.open', { who: e.who, title: e.title, note: e.note })} onClick={() => e.open && go(e.open)} />}
      <span className={`${s.evT} num`}>{e.at < day0 ? `${md(dayKey(e.at))} ${formatClock(e.at)}` : formatClock(e.at)}</span>
      <i className={s.evMark} data-kind={e.kind} aria-hidden="true" />
      <span className={s.evWho} title={e.who}>
        {e.who}
      </span>
      <span className={s.evTitle} title={e.title}>
        {e.title}
      </span>
      <span className={s.evNote} title={e.note}>
        {e.note}
      </span>
    </div>
  );
  // A pending row lands as itself; the first one also as the list's 待处理.
  return own && e.land ? <div data-nav-target={e.land}>{row}</div> : row;
}

export function DayView(p: DayViewProps) {
  const { day, isToday, events, side, onSide, go } = p;
  const f = day.focus;
  const half = Math.ceil(events.length / 2);
  const day0 = new Date(`${day.date}T00:00:00`).getTime();
  const appsNote = !day.switches.read ? t('apps.noRead') : !day.switches.sites ? t('apps.noSites') : undefined;
  return (
    <div className={s.day} data-view="d">
      <Kpis list={kpis(p)} />
      <HourPanel day={day} avg={p.avg} go={go} />
      <Side
        title={t('side.day')}
        tab={side}
        onTab={onSide}
        her={<HerRows day={day} />}
        clips={<ClipRows clips={day.her.clips} />}
        apps={f.enabled ? <AppRows apps={f.apps} sites={f.sites} note={appsNote} /> : <OffNote plugin="screen_awareness" what={t('apps.off')} go={go} />}
      />
      <Panel title={t('events.title')} count={events.length} wide nav="timeline" right={<span>{t('events.note')}</span>}>
        {p.unavailable && (
          <div className={s.off} role="note">
            <span>{t('events.unavailable')}</span>
            {p.onReread && (
              <Btn size="sm" variant="ghost" icon="refresh" onClick={p.onReread}>
                {tKey('overview:page.reread')}
              </Btn>
            )}
          </div>
        )}
        {events.length === 0 ? (
          !p.unavailable && <p className={s.empty}>{t(isToday ? 'events.emptyToday' : 'events.emptyDay')}</p>
        ) : (
          <div className={s.events}>
            {[events.slice(0, half), events.slice(half)].map((col, i) => (
              <div key={i} className={s.evCol}>
                {col.map((e) => (
                  <EventRow key={e.key} e={e} go={go} day0={day0} />
                ))}
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
