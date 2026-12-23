import { DAY } from '../../domain/units';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { dayKey } from '../../domain';
import { useDiagState } from '../../data/diag';
import { writeSettings } from '../../data/settings';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, Region, Sheet } from '../../ui';
import { secToMs } from '../../domain/units';
import i18next, { tKey } from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { STANCES, type BriefDay } from './briefDay';
import { StatPanel } from '../../ui/game';
import { BriefHealth } from '../observe/BriefHealth';
import { BriefsSec } from '../observe/BriefsSec';
import { useBriefs } from '../observe/useBriefs';
import { Tally, HourChart, type LaneMark, type Span } from './Charts';
import { itemLanding, LANE_KINDS, type DayEvent } from './events';
import type { Go } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { saveRefused } from '../../domain/errorText';
import { AppRows, ClipRows, Kpis, OffNote, Side, StanceRows, type Kpi, type SideTab } from './Parts';
import { CAT_GROUPS, dayStart, dur, hm, hoursMinutes, hourStack, md, ms, shift, stanceBand, stanceStack, sum } from './stats';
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
  onErrors: () => void;
  onCost?: (() => void) | undefined;
  unavailable?: boolean;
  onReread?: () => void;
  rereading?: boolean;
}

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:stats.${key}`, opts);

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

function hmSmall(min: number) {
  const { h, m } = hoursMinutes(min);
  return h ? (
    <>
      {h}
      <small>h</small>
      {String(m).padStart(2, '0')}
      <small>m</small>
    </>
  ) : (
    <>
      {m}
      <small>m</small>
    </>
  );
}

const usd = (v: number) => `$${v.toFixed(2)}`;
const round1 = (v: number) => String(+v.toFixed(1));

function kpis({ day, isToday, onErrors, onCost, go }: DayViewProps): Kpi[] {
  const it = day.items;
  const fgMin = sum(it.fg.hours);
  const her = day.her;
  const reply = her.said.total - her.said.self;
  const last = day.errors.at(-1);
  const list: Kpi[] = [
    {
      id: 'desk',
      label: t('kpi.onDesk'),
      value: her.on_desk_min == null ? '—' : hm(her.on_desk_min),
      said: her.on_desk_min == null ? t('kpi.none') : hm(her.on_desk_min),
      note: day.focus.enabled ? (
        <span className={s.units}>
          {t('kpi.atComputer')} {hmSmall(fgMin)}
        </span>
      ) : (
        t('kpi.scrOff')
      ),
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
    note: last ? (last.title ? t('kpi.errLast', { title: last.title }) : tKey(`overview:errors.untitled.${last.kind}`)) : t('kpi.errNone'),
    open: { run: onErrors, to: t('kpi.toErr') },
  });
  const unconfirmed = day.memories.filter((m) => m.pending).length;
  list.push({ id: 'mem', label: t('kpi.mem'), value: it.mem.today, said: String(it.mem.today), note: unconfirmed ? t('kpi.memPending', { count: unconfirmed }) : versus(isToday, it.mem.today, null, it.mem.avg7, round1), open: { run: () => go({ page: 'memory', view: 'about' }), to: t('kpi.toMem') } });
  list.push({ id: 'cost', label: t('kpi.cost'), value: usd(it.cost.today), said: usd(it.cost.today), note: versus(isToday, it.cost.today, null, it.cost.avg7, usd), ...(onCost && { open: { run: onCost, to: t('kpi.toCost') } }) });
  return list;
}

function HourPanel({ day, day0, avg, events }: Pick<DayViewProps, 'day' | 'avg' | 'events'> & { day0: number }) {
  const f = day.focus;
  const frac = (ms: number) => Math.max(0, Math.min(1, (ms - day0) / DAY));
  const quiet: Span[] = f.quiet.map((q) => ({ a: frac(secToMs(q.start)), b: frac(secToMs(q.end)) }));
  const marks: LaneMark[] = events.filter((e) => LANE_KINDS.has(e.kind)).map((e) => ({ key: e.key, at: frac(e.at), kind: e.kind, title: `${formatClock(e.at)} ${e.title}` }));
  // Without 屏幕感知 the bars are her minutes on the desktop by stance, in place of yours at the computer.
  const stack = f.enabled ? hourStack(f.categories, day.items.fg.hours) : stanceStack(day.her.state_hours);
  const hours = f.enabled ? day.items.fg.hours : stack!.rows.map(sum);
  const mean = f.enabled ? avg : null;
  const band = f.enabled ? stanceBand(day.her.state_hours) : null;
  const masked = day.items.mask;
  const legend = (stack || band || mean) && (
    <>
      {f.enabled && stack && (
        <span className={s.legend}>
          {CAT_GROUPS.map((g) => [<i key={g} data-cat={g} />, t(`group.${g}`)])}
        </span>
      )}
      {(band || !f.enabled) && (
        <span className={s.legend}>
          {STANCES.map((k) => [<i key={k} data-state={k} />, t(`stateShort.${k}`)])}
        </span>
      )}
      {mean && <span className={s.note}>{t('hour.avg')}</span>}
    </>
  );
  return (
    <StatPanel title={t('hour.title')} right={legend} className={s.main}>
      <HourChart hours={hours} stack={stack} band={band} avg={mean} marks={marks} quiet={quiet} label={t(f.enabled ? 'hour.table' : 'hour.herTable')} />
      <div className={s.foot}>
        {f.enabled && (
          <span>
            <i className={s.chip} />
            {t('quiet.sum', { count: f.quiet.length, time: dur(sum(f.quiet.map((q) => (q.end - q.start) / 60))) })}
          </span>
        )}
        {masked.enabled && (
          <span>
            {t('masked.total', { count: masked.today })}
            {day.masked.length > 0 && <em>{day.masked.map((m) => `${i18next.exists(`overview:stats.masked.kind.${m.key}`) ? t(`masked.kind.${m.key}`) : m.key} ${m.count}`).join(' · ')}</em>}
          </span>
        )}
      </div>
    </StatPanel>
  );
}

const WHY_GROUP: Record<string, string> = {
  break: 'remind',
  water: 'remind',
  back: 'greet',
  comment: 'chat',
  stuck: 'care',
  dispatch_done: 'result',
  dispatch_failed: 'result',
  dispatch_review: 'result',
  needs_review: 'result',
  succeeded: 'result',
  failed: 'result',
};
const WHY_ORDER = ['remind', 'greet', 'chat', 'care', 'result'];

function whyNote(why: BriefDay['her']['why']): string {
  const by = new Map<string, number>();
  for (const c of why) {
    const g = WHY_GROUP[c.key];
    const name = g ? t(`why.${g}`) : c.key;
    by.set(name, (by.get(name) ?? 0) + c.count);
  }
  const rank = (name: string) => {
    const i = WHY_ORDER.findIndex((g) => t(`why.${g}`) === name);
    return i < 0 ? WHY_ORDER.length : i;
  };
  return [...by].sort((a, b) => rank(a[0]) - rank(b[0])).map(([name, n]) => `${name} ${n}`).join(' · ');
}

function HerRows({ day }: { day: BriefDay }) {
  const her = day.her;
  const touches = (['drag', 'pat', 'pinch'] as const).filter((k) => her.touch[k] > 0);
  const voice = day.items.voice;
  return (
    <>
      <StanceRows states={her.states} />
      <Tally name={t('her.self')} note={whyNote(her.why)} value={t('lines', { count: her.said.self })} />
      <Tally name={t('her.reply')} note="" value={t('lines', { count: her.said.total - her.said.self })} />
      {voice.enabled && <Tally name={t('her.spoken')} note="" value={ms(voice.today)} />}
      <Tally name={t('her.touch')} note={touches.map((k) => `${t(`touch.${k}`)} ${her.touch[k]}`).join(' · ')} value={touches.length === 0 && her.on_desk_min == null ? t('kpi.none') : t('times', { count: sum(Object.values(her.touch)) })} />
      <Tally name={t('her.giveWay')} note={t('her.giveWayNote')} value={t('times', { count: her.give_way })} />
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

/** In the report's place while 每日简报 is off: what it does, and the key that turns it on. */
function ObsOff() {
  const client = useQueryClient();
  // Pressed, it stays busy until the backend has restarted with it, which draws the report instead.
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    const refused = await writeSettings(client, { [pluginKey('daily_brief')]: true }).then((r) => r.error && saveRefused(r), () => i18next.t('settings:api.noNative'));
    if (!refused) return;
    setBusy(false);
    toast(refused, { severity: 'danger' });
  };
  return (
    <StatPanel title={tKey('overview:obs.what')} nav="obs">
      <div className={s.list}>
        <div className={s.off} role="note">
          <span>{tKey('overview:obs.off')}</span>
          <Btn size="sm" variant="ghost" loading={busy} onClick={() => void turnOn()}>
            {tKey('overview:obs.turnOn')}
          </Btn>
        </div>
      </div>
    </StatPanel>
  );
}

/** The report of the shown day, or of yesterday on today, which agentd writes the next day at the brief time. */
function ObsBrief({ date, isToday }: { date: string; isToday: boolean }) {
  const b = useBriefs();
  const [all, setAll] = useState(false);
  const of = isToday ? shift(date, -1) : date;
  const r = b.reports.find((x) => x.period === 'daily' && x.date === of);
  const minute = b.list.data?.settings.minute ?? 9 * 60;
  const due = new Date(dayStart(shift(of, 1))).setMinutes(minute);
  const ot = (key: string, opts?: Record<string, unknown>) => tKey(`overview:obs.${key}`, opts);
  const parts = r && ([
    [null, [r.headline, ...r.projects.map((p) => (p.project ? `${p.project} │ ${p.summary}` : p.summary))]],
    ['open', r.open_loops],
    ['suggestions', r.suggestions],
  ] as const);
  return (
    <StatPanel
      title={ot('title', { date: md(of) })}
      nav="obs"
      right={
        <Btn size="sm" variant="text" onClick={() => setAll(true)}>
          {ot('full')}
        </Btn>
      }
    >
      <Region
        q={b.list}
        what={ot('what')}
        reserve={{ rows: 2 }}
        isEmpty={() => !r}
        empty={{ text: Date.now() < due ? ot('pending', { time: formatClock(due) }) : ot('empty') }}
      >
        {() =>
          parts && (
            <div className={s.list}>
              {parts.map(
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
              )}
            </div>
          )
        }
      </Region>
      {!r && <BriefHealth attempts={b.list.data?.attempts.filter((a) => a.period === 'daily' && a.date === of)} onRetry={b.generate} />}
      {all && (
        <Sheet open title={ot('all')} width={480} onClose={() => setAll(false)}>
          <BriefsSec no="01" />
        </Sheet>
      )}
    </StatPanel>
  );
}

export function DayView(p: DayViewProps) {
  const { day, isToday, events, side, onSide, go } = p;
  const f = day.focus;
  const half = Math.ceil(events.length / 2);
  const writes = usePlugins().daily_brief;
  const day0 = dayStart(day.date);
  const shots = useDiagState({ enabled: isToday && side === 'apps' && f.enabled, select: (d) => d.budget.screenshots }).data;
  const appsNote = !day.switches.read ? t('apps.noRead') : !day.switches.sites ? t('apps.noSites') : undefined;
  return (
    <div className={s.day} data-view="d">
      <Kpis list={kpis(p)} />
      <HourPanel day={day} day0={day0} avg={p.avg} events={events} />
      <Side
        title={t('side.day')}
        tab={side}
        onTab={onSide}
        her={<HerRows day={day} />}
        clips={<ClipRows clips={day.her.clips} />}
        apps={
          f.enabled ? (
            <>
              <AppRows apps={f.apps} sites={f.sites} note={appsNote} />
              {isToday && shots && <p className={s.sub}>{t('apps.shots', shots)}</p>}
            </>
          ) : (
            <OffNote plugin="screen_awareness" what={t('apps.off')} go={go} />
          )
        }
      />
      <StatPanel title={t('events.title')} nav="timeline" right={<span className={s.note}>{t('events.note')}</span>}>
        {p.unavailable && (
          <div className={s.off} role="note">
            <span>{t('events.unavailable')}</span>
            {p.onReread && (
              <Btn size="sm" variant="ghost" icon="refresh" loading={p.rereading} onClick={p.onReread}>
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
      </StatPanel>
      {writes ? <ObsBrief date={day.date} isToday={isToday} /> : <ObsOff />}
    </div>
  );
}
