import { useRef, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatDuration, type ActiveRun, type Session, type VisualStateKey } from '../../domain';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { Btn, Empty, Fold, fxCalm, Icon, Missing, Region, StatusTag, type IconName, type RegionSource } from '../../ui';
import { StatusLamp } from '../../ui/game';
import type { RunRow } from './briefModel';
import { Selected, TrackTip, useCellIn, type MissionTone } from './MissionFx';
import type { Go } from './nav';
import shared from './Page.module.css';
import styles from './RunningSection.module.css';

export interface RunningSectionProps {
  /** The `/sessions` and `/agent/runs` read. */
  q: RegionSource<unknown>;
  rows: RunRow[];
  convs: number;
  /** Coding sessions in the rows; undefined with 智能体会话 off. */
  code?: number | undefined;
  activeRuns: Record<string, ActiveRun>;
  now: number;
  /** Plans were lost on a feed reset: step counts wait for the next plan event. */
  lost: boolean;
  go: Go;
  onJumpSession: (session: Session) => void;
  /** Count of enabled schedules (`enabled === true`); undefined with 派发任务与定时任务 off, which leaves out the 定时任务 link. */
  schedules?: number | undefined;
}

/** At most this many rows; the rest fold into 「另有 N 项」. */
const SHOWN = 3;

type StateWord = 'runningTool' | 'inProgress' | 'thinking' | 'compacting' | 'subagent' | 'awaitingApproval' | 'awaitingInput' | 'idle' | 'working';

const CODE_STATE: Readonly<Record<string, [VisualStateKey, StateWord]>> = {
  running_tool: ['running_tool', 'runningTool'],
  running: ['running', 'inProgress'],
  accepted: ['running', 'inProgress'],
  thinking: ['thinking', 'thinking'],
  compacting: ['thinking', 'compacting'],
  subagent: ['running', 'subagent'],
  awaiting_approval: ['awaiting_approval', 'awaitingApproval'],
  awaiting_input: ['awaiting_input', 'awaitingInput'],
  idle: ['idle', 'idle'],
};

const RUN_LABEL: Readonly<Record<string, StateWord>> = { thinking: 'thinking', running_tool: 'runningTool', awaiting_approval: 'awaitingApproval', awaiting_input: 'awaitingInput', waiting_user: 'awaitingInput' };

const stateText = (w: StateWord) => i18next.t(`overview:running.state.${w}`);

const dirOf = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;

/** How long a row has run; under a second reads 刚开始. */
const elapsed = (ms: number) => (ms < 1000 ? i18next.t('overview:running.justStarted') : formatDuration(ms));

interface LineProps {
  icon: IconName;
  title: string;
  meta: ReactNode;
  /** The full last line when `meta` is not plain text. */
  metaTitle?: string;
  state: ReactNode;
  cap: ReactNode;
  label: string;
  onClick: () => void;
  /** Running work has a solid ink frame, background work a dashed one, idle work a chip fill. */
  frame?: 'run' | 'bg' | 'idle';
  /** Waits on you: the selection is drawn in yellow. */
  wait?: boolean;
}

const WAIT = new Set(['awaiting_approval', 'awaiting_input', 'waiting_user']);

/** A run waiting on the user keeps the yellow block; any other state is a lamp. */
const Mark = ({ state, label }: { state: VisualStateKey; label: string }) => (WAIT.has(state) ? <StatusTag state={state} label={label} /> : <StatusLamp state={state} label={label} />);

/** One record row: an icon slot, title and last line, state and a caption at the right; focus selects it as a mission cell. */
function Line({ icon, title, meta, metaTitle, state, cap, label, onClick, frame, wait }: LineProps) {
  const [sel, setSel] = useState(false);
  const [tip, setTip] = useState(false);
  const ic = useRef<HTMLSpanElement>(null);
  const tone: MissionTone = wait ? 'yellow' : frame === 'bg' ? 'green' : 'blue';
  const select = () => {
    setSel(true);
    setTip(!fxCalm());
  };
  return (
    <button type="button" className={styles.rr} data-frame={frame} data-sel={sel || undefined} onClick={onClick} onFocus={select} onBlur={() => setSel(false)} aria-label={label}>
      {sel && <Selected tone={tone} />}
      <span ref={ic} className={styles.rrIc} aria-hidden="true" data-g="ringOuter">
        <Icon name={icon} size={16} />
        {tip && <TrackTip root={ic} tone={tone} onDone={() => setTip(false)} />}
      </span>
      <span className={styles.rrB}>
        <span className={styles.rrT} title={title}>
          {title}
        </span>
        <span className={styles.rrM} title={typeof meta === 'string' ? meta : metaTitle}>
          {meta}
        </span>
      </span>
      <span className={styles.rrA}>
        {state}
        <span className={styles.cap}>{cap}</span>
      </span>
    </button>
  );
}

function Row({ r, p }: { r: RunRow; p: RunningSectionProps }) {
  const { t: tr } = useTranslation(['overview', 'common', 'plugins']);
  const { go, now } = p;
  const devMode = useDevMode();
  if (r.k === 'conv') {
    const c = r.conv;
    const ago = Math.max(1, Math.round((now - c.updated_at) / 60_000));
    return (
      <Line
        icon="send"
        frame={c.busy ? 'run' : 'idle'}
        title={c.title}
        meta={c.last ? tr('running.quote', { text: c.last }) : c.last === undefined ? tr('running.repliesFailed') : tr('running.noReply')}
        state={c.busy ? <StatusLamp state="running" label={stateText('working')} /> : <span className={styles.cap}><Trans t={tr} i18nKey="running.minutesAgo" count={ago} components={{ num: <span className="num" /> }} /></span>}
        cap={devMode && <Trans t={tr} i18nKey="running.turnNo" values={{ n: c.turn_count }} components={{ num: <span className="num" /> }} />}
        label={tr('running.convLabel', { title: c.title })}
        onClick={() => go({ page: 'chat', conv: c.id })}
      />
    );
  }
  if (r.k === 'task') {
    const t = r.task;
    const run = p.activeRuns[t.id];
    const steps = run?.plan && !p.lost ? run.plan.steps : [];
    const step = steps.find((s) => s.status === 'in_progress' || s.status === 'waiting');
    const label = stateText((run && RUN_LABEL[run.state]) ?? 'working');
    const what = run?.tool ?? step?.text;
    return (
      <Line
        icon="bolt"
        frame="bg"
        wait={WAIT.has(run?.state ?? '')}
        title={t.title || tr('running.withdrawn')}
        meta={what ? tr('running.roleMeta', { what }) : tr('ov.roleTask')}
        state={<Mark state={run?.state ?? 'running'} label={label} />}
        cap={steps.length ? <Trans t={tr} i18nKey="running.steps" values={{ done: steps.filter((s) => s.status === 'completed').length + (step ? 1 : 0), total: steps.length }} components={{ num: <span className="num" /> }} /> : <span className="num">{run ? elapsed(now - run.started_at) : <Missing why="na" />}</span>}
        label={tr('running.taskLabel', { title: t.title, state: label })}
        onClick={() => go({ page: 'tasks', sel: t.id })}
      />
    );
  }
  const s = r.session;
  const [state, word] = CODE_STATE[s.state] ?? ['running', 'inProgress'];
  const text = stateText(word);
  return (
    <Line
      icon="tool"
      frame={s.state === 'idle' ? 'idle' : s.kind === 'ext' ? 'bg' : 'run'}
      wait={WAIT.has(s.state)}
      title={s.title}
      meta={
        <>
          {s.agent} │ <span className={styles.mono}>{dirOf(s.cwd)}</span>
          {s.last_line ? ` │ ${tr('running.quote', { text: s.last_line })}` : ''}
        </>
      }
      metaTitle={`${s.agent} │ ${dirOf(s.cwd)}${s.last_line ? ` │ ${tr('running.quote', { text: s.last_line })}` : ''}`}
      state={<Mark state={state} label={text} />}
      cap={<span className="num">{elapsed(now - (r.started ?? s.since))}</span>}
      label={tr(s.own && s.task_id ? 'running.sessionTask' : 'running.sessionGo', { agent: s.agent, title: s.title, state: text })}
      onClick={() => {
        // The tasks page lists no external session; its row switches to its terminal.
        if (s.own && s.task_id) go({ page: 'tasks', sel: s.task_id });
        else p.onJumpSession(s);
      }}
    />
  );
}

/** A list cell; it fades in as a mission cell. */
function Cell({ run, children }: { run?: string; children: ReactNode }) {
  const ref = useCellIn<HTMLLIElement>();
  return (
    <li ref={ref} data-run={run} data-nav-target={run && `task-${run}`} data-g="cell">
      {children}
    </li>
  );
}

const titleOf = (r: RunRow) => (r.k === 'conv' ? r.conv.title : r.k === 'task' ? r.task.title || i18next.t('overview:running.withdrawn') : r.session.title);

/**
 * 进行中：执行中的对话、角色任务和智能体会话，最多 3 行，其余收进「另有 N 项」折叠段。
 * 收起的行里等你的不自动打开：它们要你做的事在待处理。
 */
export function RunningSection(p: RunningSectionProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { rows, go } = p;
  const shown = rows.slice(0, SHOWN);
  const hidden = rows.slice(SHOWN);
  const loaded = p.q.data !== undefined;
  const cells = (list: RunRow[]) =>
    list.map((r) => (
      <Cell key={r.id} run={r.id}>
        <Row r={r} p={p} />
      </Cell>
    ));
  return (
    <div className={shared.run}>
      <Fold
        id="running"
        variant="head"
        label={t('common:status.inProgress')}
        count={loaded ? rows.length : undefined}
        defaultOpen
        autoOpen={p.q.status === 'error'}
        right={
          <>
            {loaded && (
              <span className={styles.headCap}>
                <Trans t={t} i18nKey="running.convs" values={{ n: p.convs }} components={{ num: <span className="num" /> }} />
                {p.code !== undefined && (
                  <>
                    {' '}│ <Trans t={t} i18nKey="running.agents" values={{ n: p.code }} components={{ num: <span className="num" /> }} />
                  </>
                )}
              </span>
            )}
            {p.schedules !== undefined && (
              <Btn size="sm" variant="text" onClick={() => go({ page: 'tasks', tab: 'sched' })}>
                {p.schedules > 0 ? (
                  <>
                    <Trans t={t} i18nKey="running.schedulesOn" values={{ n: p.schedules }} components={{ num: <span className="num" /> }} />
                  </>
                ) : (
                  t('running.schedules')
                )}
              </Btn>
            )}
          </>
        }
      >
        {/* Three rows high. */}
        <Region q={p.q} what={t('running.what')} reserve={{ height: 180 }} skel="rows" isEmpty={() => false}>
          {() => (
            <>
              <ul className={styles.rows} aria-label={t('common:status.inProgress')}>
                {cells(shown)}
                {p.code === 0 && (
                  <Cell>
                    <Empty inline title={t('running.noSessions')} />
                  </Cell>
                )}
                {p.code === undefined && rows.length === 0 && (
                  <Cell>
                    <Empty inline title={t('running.nothing')} />
                  </Cell>
                )}
              </ul>
              {hidden.length > 0 && (
                <div className={styles.rest}>
                  <Fold id="running-rest" label={t('running.more', { count: hidden.length })} summary={hidden.map(titleOf).join(' │ ')}>
                    <ul className={styles.rows} aria-label={t('running.restAria')}>
                      {cells(hidden)}
                    </ul>
                  </Fold>
                </div>
              )}
            </>
          )}
        </Region>
      </Fold>
    </div>
  );
}
