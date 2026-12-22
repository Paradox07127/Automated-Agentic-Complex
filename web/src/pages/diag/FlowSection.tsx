import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatMs, type VisualStateKey } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, SecHead, Sheet, Skel } from '../../ui';
import { GameTable, ReadTick, StatusLamp } from '../../ui/game';
import { DgFlow } from './DgFlow';
import { STATE_TEXT, type FlowEdge, type FlowNode, type NodeId, type NodeState } from './flow';
import styles from './Flow.module.css';

const LAMP: Record<NodeState, VisualStateKey> = { ok: 'ok', fail: 'failed', att: 'warning', idle: 'idle' };

/** One failed turn of the last hour, placed on its node. */
export interface FailRow {
  /** trace_id */
  id: string;
  turn_id: string;
  at: number;
  /** 你说 / 她主动 */
  src: string;
  /** The failed event's code, or its kind. */
  code: string;
}

interface FlowSectionProps {
  nodes: FlowNode[];
  edges: FlowEdge[];
  loading: boolean;
  /** Why /trace/turns could not be read. */
  error: string | null;
  onRetry: () => void;
  /** Failed turns of the last hour whose events could not be read, so no node shows where they failed. */
  failsUnread: { count: number; why: string } | null;
  onRetryFails: () => void;
  /** Why /trace/decisions could not be read: 会话 and 审批 have no counts then. */
  decisionsUnread: string | null;
  onRetryDecisions: () => void;
  turns: number;
  fails: number;
  /** Label of the node the turn in progress is on; null while none runs. */
  liveAt: string | null;
  live: [NodeId, NodeId] | null;
  /** agentd is gone. */
  dead: boolean;
  calm: boolean;
  sel: NodeId | null;
  onPick: (id: NodeId) => void;
  onClear: () => void;
  onStation: (station: 'obs' | 'interp' | 'mem') => void;
  failsOf: (id: NodeId) => FailRow[];
  approvals: number;
  onTasks: () => void;
  /** 对话轮次: that turn, or the list. */
  onTrace: (turnId: string | null) => void;
  onChat: () => void;
  /** 功能, for a voice node waiting on an unreachable TTS. */
  onVoice: () => void;
  /** 近 24 小时 and 模型调用 below the flow. */
  children?: ReactNode;
}

/** 管道: the last hour of the turn pipeline; a node opens its failures in the right column. */
export function FlowSection(p: FlowSectionProps) {
  const { t } = useTranslation(['diag', 'common']);
  const node = p.sel ? (p.nodes.find((n) => n.id === p.sel) ?? null) : null;
  return (
    <section className={styles.sec} aria-label={t('flow.section')}>
      <SecHead
        title={t('flow.title')}
        info={t('flow.info')}
        right={
          <>
            <span className={styles.head}>
              <Trans
                t={t}
                i18nKey="flow.head"
                values={{ turns: p.turns, fails: p.fails }}
                components={{ num: <b className="num" />, bad: <b className="num" data-bad={p.fails > 0 || undefined} /> }}
              />
              {p.liveAt && <StatusLamp state="running" label={t('flow.liveAt', { node: p.liveAt })} />}
            </span>
          </>
        }
      />
      {p.error && (
        <p className={styles.note} role="status">
          {t('flow.turnsUnreadable', { why: p.error })}{' '}
          <Btn size="sm" icon="refresh" onClick={p.onRetry}>
            {t('common:actions.retry')}
          </Btn>
        </p>
      )}
      {p.failsUnread && (
        <p className={styles.note} role="status">
          {t('flow.failsUnplaced', { count: p.failsUnread.count, why: p.failsUnread.why })}{' '}
          <Btn size="sm" icon="refresh" onClick={p.onRetryFails}>
            {t('common:actions.retry')}
          </Btn>
        </p>
      )}
      {p.decisionsUnread && (
        <p className={styles.note} role="status">
          {t('flow.decisionsUnreadable', { why: p.decisionsUnread })}{' '}
          <Btn size="sm" icon="refresh" onClick={p.onRetryDecisions}>
            {t('common:actions.retry')}
          </Btn>
        </p>
      )}
      {!p.loading && !p.error && p.turns === 0 && (
        <p className={styles.note}>
          {t('shared.noTurnsLastHour')}{' '}
          <Btn size="sm" onClick={p.onChat}>
            {t('flow.goChat')}
          </Btn>
        </p>
      )}
      <div className={styles.wrap}>
        <div className={styles.face}>
          {p.loading ? <Skel rows={3} shape="cards" /> : <DgFlow nodes={p.nodes} edges={p.edges} sel={p.sel} onPick={p.onPick} onStation={p.onStation} live={p.live} dead={p.dead} calm={p.calm} />}
        </div>
        <Sheet open={node != null} title={node ? t('flow.nodeTitle', { node: node.label }) : t('flow.legend.title')} head="none" dockFrom={1200} onClose={p.onClear}>
          {node ? <NodeDetail node={node} fails={p.failsOf(node.id)} approvals={p.approvals} onTasks={p.onTasks} onTrace={p.onTrace} onClear={p.onClear} onVoice={p.onVoice} /> : <Legend />}
        </Sheet>
      </div>
      {p.children && <div className={styles.two}>{p.children}</div>}
    </section>
  );
}

function NodeDetail({ node, fails, approvals, onTasks, onTrace, onClear, onVoice }: { node: FlowNode; fails: FailRow[]; approvals: number; onTasks: () => void; onTrace: (turnId: string | null) => void; onClear: () => void; onVoice: () => void }) {
  const { t } = useTranslation(['diag', 'common']);
  const s = node.stat;
  return (
    <div className={styles.side}>
      <div className={styles.sideHead}>
        <b>{node.label}</b>
        <StatusLamp state={LAMP[node.state]} label={STATE_TEXT[node.state]} />
      </div>
      <div className={styles.band}>
        <ReadTick value={String(s?.count ?? 0)} label={t('shared.lastHour')} />
        <ReadTick value={String(s?.fail ?? 0)} label={t('common:status.failed')} tone={s?.fail ? 'bad' : 'ink'} />
        <ReadTick value={s?.p50 == null ? '—' : formatMs(s.p50).split(' ')[0]} unit={s?.p50 == null ? undefined : formatMs(s.p50).split(' ')[1]} label={t('flow.p50')} tone="ink" />
      </div>
      {node.id === 'appr' && approvals > 0 && (
        <div className={styles.gr}>
          <span>{t('flow.approvals', { count: approvals })}</span>
          <Btn size="sm" onClick={onTasks}>
            {t('flow.goTasks')}
          </Btn>
        </div>
      )}
      {fails.length > 0 ? (
        <GameTable
          label={t('flow.recentFails')}
          columns={[
            { key: 't', label: t('flow.time'), width: '68px' },
            { key: 'c', label: t('common:status.failed'), width: 'minmax(0, 1fr)' },
          ]}
          rows={fails.map((f) => ({
            id: f.id,
            tone: 'fail' as const,
            cells: {
              t: <span className="num">{formatClock(f.at, { seconds: true })}</span>,
              c: (
                <span>
                  {f.src} │ <span className={styles.code}>{f.code}</span>
                </span>
              ),
            },
            end: (
              <Btn size="sm" onClick={() => onTrace(f.turn_id)}>
                {t('common:actions.open')}
              </Btn>
            ),
          }))}
        />
      ) : (
        <p className={styles.note}>{t('flow.noFails')}</p>
      )}
      <div className={styles.acts}>
        {node.id === 'tts' && node.state === 'att' && (
          <Btn size="sm" go onClick={onVoice}>
            {t('common:actions.goToSettings')}
          </Btn>
        )}
        <Btn size="sm" onClick={() => onTrace(null)}>
          {t('flow.viewInTurns')}
        </Btn>
        <Btn size="sm" variant="secondary" onClick={onClear}>
          {t('shared.deselect')}
        </Btn>
      </div>
    </div>
  );
}

function Legend() {
  const { t } = useTranslation('diag');
  const rows: NodeState[] = ['ok', 'fail', 'att', 'idle'];
  return (
    <div className={styles.side}>
      <div className={styles.sideHead}>
        <b>{t('flow.legend.title')}</b>
      </div>
      {rows.map((st) => (
        <div key={st} className={styles.gr}>
          <StatusLamp state={LAMP[st]} label={STATE_TEXT[st]} />
          <span>{t(`flow.legend.${st}`)}</span>
        </div>
      ))}
      <p className={styles.note}>{t('flow.legend.note')}</p>
    </div>
  );
}
