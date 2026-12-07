import { useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock, type PendingItem, type Question } from '../../domain';
import { dangerRuleText } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import type { Go } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn, Icon } from '../../ui';
import { KIND_LABEL, requestKey } from '../overview/pending';
import { Slab, unit } from '../../ui/game/Slab';
import type { useOverviewActions } from '../overview/useOverviewActions';
import { dateText } from './Cards';
import styles from './Disc.module.css';

type Approval = PendingItem & { kind: 'approval' };

/** The answer a role approval sends: agentd's own option words. */
type AnswerLabel = Parameters<ReturnType<typeof useOverviewActions>['onAnswer']>[1];
const ALLOW = PROTOCOL.answers.allow as AnswerLabel;
const DENY = PROTOCOL.answers.deny as AnswerLabel;

export interface DiscProps {
  /** The disc's accessible name. */
  title: string;
  /** What waits on the user now, most urgent first. */
  urgent: readonly PendingItem[];
  /** Absent while 日报与简报 is off: nothing reads today's runs. */
  report: Report | null;
  /** What runs now; null while neither 智能体会话 nor 派发任务与定时任务 is on. */
  running: readonly RunItem[] | null;
  /** Each settles once agentd has answered, so the item's buttons stay off until then. */
  act: {
    onApprove: (item: Approval, decision: 'allow' | 'deny' | 'allow_session') => Promise<void>;
    onAnswer: (item: Question, label: AnswerLabel) => Promise<void>;
    onReply: (item: Question, answers: Record<string, string[]>) => Promise<void>;
  };
  go: Go;
  /** Nothing it lists is on: this takes the place of 待批准, 在做 and the report. */
  idle?: ReactNode;
}

/** Options one click can answer; a question with more, or several questions, is answered on 每日简报. */
const QUICK = 3;

/** The first waiting item, decided here: an approval by 批准 / 拒绝, a one-question choice by its options. */
function Focus({ item, act, go }: { item: PendingItem; act: DiscProps['act']; go: Go }) {
  const { t } = useTranslation(['home', 'common']);
  const plugins = usePlugins();
  const open = () => go(resolveWorkRoute(plugins, { kind: 'item', id: item.id }));
  // A call that hit a danger rule is not approved from here in one click: its card on 每日简报 shows the whole command.
  const danger = item.kind !== 'review' && item.dangerous ? dangerRuleText(item.danger_rule ?? '') : null;
  const one = item.kind === 'question' && item.interaction_kind === 'question' && item.questions.length === 1 ? item.questions[0] : undefined;
  const [busy, setBusy] = useState(false);
  const send = (decide: () => Promise<void>) => () => {
    setBusy(true);
    void decide().finally(() => setBusy(false));
  };
  return (
    <div className={styles.focus} data-depth="" role="group" aria-label={t('disc.itemLabel', { kind: KIND_LABEL[item.kind], title: item.title })}>
      <button type="button" className={styles.focusT} onClick={open}>
        <b>{item.title}</b>
        <span>{item.source}</span>
        {danger && <em>{t('disc.dangerHit', { rule: danger })}</em>}
      </button>
      <div className={styles.focusActs}>
        {danger && item.kind !== 'review' ? (
          <>
            <Btn size="sm" variant="secondary" onClick={open}>{t('common:actions.view')}</Btn>
            <Btn size="sm" variant="secondary" loading={busy} onClick={send(() => (item.kind === 'approval' ? act.onApprove(item, 'deny') : act.onAnswer(item, DENY)))}>{t('common:actions.deny')}</Btn>
          </>
        ) : item.kind === 'approval' ? (
          <>
            <Btn size="sm" variant="primary" loading={busy} onClick={send(() => act.onApprove(item, 'allow'))}>{t('common:actions.approve')}</Btn>
            <Btn size="sm" variant="secondary" loading={busy} onClick={send(() => act.onApprove(item, 'deny'))}>{t('common:actions.deny')}</Btn>
          </>
        ) : item.kind === 'question' && item.interaction_kind === 'approval' ? (
          <>
            <Btn size="sm" variant="primary" loading={busy} onClick={send(() => act.onAnswer(item, ALLOW))}>{t('common:actions.allow')}</Btn>
            <Btn size="sm" variant="secondary" loading={busy} onClick={send(() => act.onAnswer(item, DENY))}>{t('common:actions.deny')}</Btn>
          </>
        ) : item.kind === 'question' && one && one.options.length > 0 && one.options.length <= QUICK ? (
          one.options.map((o) => (
            <Btn key={o.label} size="sm" variant="secondary" loading={busy} onClick={send(() => act.onReply(item, { [one.id]: [o.label] }))}>{o.label}</Btn>
          ))
        ) : (
          <Btn size="sm" variant="secondary" onClick={open}>{item.kind === 'review' ? t('disc.goReview') : t('disc.goAnswer')}</Btn>
        )}
      </div>
    </div>
  );
}

/** Today's work for the disc's report: runs finished and started today, and what runs now (absent while nothing counts it). */
export interface Report {
  done: number;
  total: number;
  running?: number | null;
}

const REPORT = { w: 272, h: 58 } as const;
/** A rounded rectangle, as every key in the app. */
const REPORT_PTS = [[0, 0], [1, 0], [1, 1], [0, 1]] as const;

/** The report plaque at the disc's foot, as the game's 探索等级 plaque over its stamina bar: done / total and a bar. */
function ReportPlate({ done, total, running, onClick }: Report & { onClick: () => void }) {
  const { t } = useTranslation(['home', 'common']);
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <button type="button" className={styles.report} aria-label={t('disc.report.label', { done, total })} onClick={onClick}>
      <Slab pts={unit(REPORT_PTS, REPORT.w, REPORT.h)} w={REPORT.w} h={REPORT.h} depth={6} tone="dark">
      <span className={styles.repIn}>
      <span className={styles.repHead}>
        <span className={styles.repLabel}>{t('disc.report.title')}</span>
        <b className="num">{String(done).padStart(2, '0')}</b>
        <span className={`${styles.repOf} num`}>/ {String(total).padStart(2, '0')}</span>
        {running != null && <span className={styles.repRun}>{t('disc.report.running', { count: running })}</span>}
      </span>
      <span className={styles.repBar} aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
      <span className={`${styles.repPct} num`} aria-hidden="true">{pct}%</span>
      </span>
      </Slab>
    </button>
  );
}

/** A running conversation, task or coding session on the 在做 page. */
export interface RunItem {
  id: string;
  kind: 'conv' | 'task' | 'agent';
  title: string;
  /** Agent or project, when known. */
  sub: string | null;
  go: () => void;
}

type Tab = 'pending' | 'running';

/** Rows the 在做 page lists before "另有 N 个". */
const RUN_ROWS = 3;

function Running({ items, go }: { items: readonly RunItem[]; go: Go }) {
  const { t } = useTranslation(['home', 'common']);
  if (items.length === 0) return <p className={styles.calm}>{t('disc.calmRun')}</p>;
  const more = items.length - RUN_ROWS;
  return (
    <div className={styles.list}>
      {items.slice(0, RUN_ROWS).map((r) => (
        <button key={r.id} type="button" className={styles.row} aria-label={t('disc.itemLabel', { kind: t(`page.runKind.${r.kind}`), title: r.title })} onClick={r.go}>
          <span className={styles.kind}>{t(`page.runKind.${r.kind}`)}</span>
          <span className={styles.rowT}>
            {r.title}
            {r.sub && <small>{r.sub}</small>}
          </span>
          <Icon name="chev" size={12} />
        </button>
      ))}
      {more > 0 && (
        <button type="button" className={styles.row} aria-label={t('disc.moreRunLabel', { count: more })} onClick={() => go({ page: 'overview', focus: 'running' })}>
          <Icon name="bolt" size={14} />
          <span className={styles.rowT}>{t('disc.moreRun', { count: more })}</span>
          <Icon name="chev" size={12} />
        </button>
      )}
    </div>
  );
}

const TAB_NAME = { pending: 'common:status.pending', running: 'common:status.inProgress' } as const satisfies Record<Tab, string>;

/** A drag or trackpad swipe this far across the panel, in stage px, turns the page. */
const SWIPE = 40;
/** One trackpad swipe sends many wheel events: after a turn, the rest within this many ms are ignored. */
const SWIPE_MS = 450;
/** Sideways wheel events further apart than this many ms belong to separate gestures and do not add up. */
const GESTURE_GAP_MS = 150;

/** The centre disc over the map: tabs for what waits on the user and what runs, over today's report. */
export function Disc({ title, urgent, report, running, act, go, idle }: DiscProps) {
  const { t } = useTranslation(['home', 'common']);
  const plugins = usePlugins();
  const tabs: Tab[] = ['pending', ...(running ? (['running'] as const) : [])];
  const [picked, setPicked] = useState<Tab | null>(null);
  const tab = picked && tabs.includes(picked) ? picked : urgent.length > 0 || !running?.length ? 'pending' : 'running';
  const count: Record<Tab, number | null> = { pending: urgent.length, running: running?.length ?? null };
  // dir: which way the last turn went, for the panel's slide; swiped: the last drag turned (or tried to turn) the page,
  // so the click it ends in is not a press; wheel: the swipe so far, when it last moved and when it last turned.
  const [dir, setDir] = useState<1 | -1>(1);
  const swiped = useRef(false);
  const wheel = useRef({ dx: 0, last: 0, at: 0 });
  const pick = (t: Tab) => {
    setDir(tabs.indexOf(t) < tabs.indexOf(tab) ? -1 : 1);
    setPicked(t);
  };
  const turn = (d: 1 | -1) => {
    const next = tabs[tabs.indexOf(tab) + d];
    if (next) pick(next);
  };
  // The release is read on the window: a drag may end outside the panel.
  const onDown = (e: PointerEvent) => {
    const [x, y] = [e.clientX, e.clientY];
    swiped.current = false;
    const end = (u: globalThis.PointerEvent) => {
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      const [dx, dy] = [u.clientX - x, u.clientY - y];
      if (u.type !== 'pointerup' || Math.abs(dx) <= SWIPE || Math.abs(dx) <= Math.abs(dy)) return;
      swiped.current = true;
      turn(dx < 0 ? 1 : -1);
    };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };
  const onClickCapture = (e: MouseEvent) => {
    if (!swiped.current) return;
    swiped.current = false;
    e.preventDefault();
    e.stopPropagation();
  };
  const onWheel = (e: WheelEvent) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const w = wheel.current;
    if (e.timeStamp - w.at < SWIPE_MS) return;
    if (e.timeStamp - w.last > GESTURE_GAP_MS) w.dx = 0;
    w.dx += e.deltaX;
    w.last = e.timeStamp;
    if (Math.abs(w.dx) < SWIPE) return;
    turn(w.dx > 0 ? 1 : -1);
    wheel.current = { dx: 0, last: e.timeStamp, at: e.timeStamp };
  };
  const [first, ...rest] = urgent;
  if (idle)
    return (
      <section className={styles.disc} aria-label={title} data-g="map">
        <div className={styles.panel}>{idle}</div>
      </section>
    );
  return (
    <section className={styles.disc} aria-label={title} data-g="map" data-busy={first ? '' : undefined}>
      {tabs.length > 1 && (
        <div className={styles.tabs} role="tablist" aria-label={t('disc.tablist')}>
          {tabs.map((x) => (
            <button key={x} type="button" role="tab" aria-selected={x === tab} className={styles.tab} onClick={() => pick(x)}>
              {t(TAB_NAME[x])}
              {count[x] != null && count[x] > 0 && <b className="num">{count[x]}</b>}
            </button>
          ))}
        </div>
      )}
      <div
        key={tab}
        className={styles.panel}
        role={tabs.length > 1 ? 'tabpanel' : undefined}
        aria-label={t(TAB_NAME[tab])}
        data-dir={dir}
        onPointerDown={tabs.length > 1 ? onDown : undefined}
        onClickCapture={onClickCapture}
        onWheel={tabs.length > 1 ? onWheel : undefined}
      >
        {tab === 'running' && running ? (
          <Running items={running} go={go} />
        ) : first ? (
          <>
            <Focus key={requestKey(first)} item={first} act={act} go={go} />
            {rest.length > 0 && (
              <button type="button" className={styles.row} aria-label={t('disc.moreWaitLabel', { count: rest.length })} onClick={() => go(resolveWorkRoute(plugins, { kind: 'pending' }))}>
                <Icon name="hand" size={14} />
                <span className={styles.rowT}>{t('disc.moreWait', { count: rest.length })}</span>
                <Icon name="chev" size={12} />
              </button>
            )}
          </>
        ) : (
          <p className={styles.calm}>{t('disc.calm')}</p>
        )}
      </div>
      {report && <ReportPlate {...report} onClick={() => go({ page: 'overview' })} />}
    </section>
  );
}

/** The disc's idle face: the time, the date and what she is doing now. */
export function Now({ now, her }: { now: number; her: string | null }) {
  return (
    <>
      <time className={`${styles.nowT} num`} dateTime={new Date(now).toISOString()}>
        {formatClock(now)}
      </time>
      <span className={styles.nowD}>{dateText(now)}</span>
      {her && <span className={styles.nowS}>{her}</span>}
    </>
  );
}
