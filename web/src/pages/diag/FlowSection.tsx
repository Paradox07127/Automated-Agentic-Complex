import type { ReactNode } from 'react';
import type { Go } from '../../shell/nav';
import { Trans, useTranslation } from 'react-i18next';
import { formatMs, type VisualStateKey } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { Btn, SecHead, Sheet, Skel } from '../../ui';
import { GameTable, ReadTick, StatusLamp } from '../../ui/game';
import { DgFlow } from './DgFlow';
import { STATE_TEXT, type FlowEdge, type FlowNode, type NodeId, type NodeState } from './flow';
import styles from './Flow.module.css';

const LAMP: Record<NodeState, VisualStateKey> = { ok: 'ok', fail: 'failed', att: 'warning', idle: 'idle' };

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
  liveAt: string | null;
  live: [NodeId, NodeId] | null;
  dead: boolean;
  calm: boolean;
  sel: NodeId | null;
  onPick: (id: NodeId) => void;
  onClear: () => void;
  onStation: (station: 'obs' | 'interp' | 'mem') => void;
  failsOf: (id: NodeId) => FailRow[];
  approvals: number;
  go: Go;
  children: ReactNode;
}

export function FlowSection(p: FlowSectionProps) {
  const { t } = useTranslation(['diag', 'common']);
  const node = p.sel ? (p.nodes.find((n) => n.id === p.sel) ?? null) : null;
  return (
    <section className={styles.sec} aria-label={t('flow.section')}>
      <SecHead
        title={t('flow.title')}
        info={t('flow.info')}
        right={
          <span className={styles.head}>
            <Trans
              t={t}
              i18nKey="flow.head"
              values={{ turns: p.turns, fails: p.fails }}
              components={{ num: <b className="num" />, bad: <b className="num" data-bad={p.fails > 0 || undefined} /> }}
            />
            {p.liveAt && <StatusLamp state="running" label={t('flow.liveAt', { node: p.liveAt })} />}
          </span>
        }
      />
      {p.error && <Unread onRetry={p.onRetry}>{t('flow.turnsUnreadable', { why: p.error })}</Unread>}
      {p.failsUnread && <Unread onRetry={p.onRetryFails}>{t('flow.failsUnplaced', p.failsUnread)}</Unread>}
      {p.decisionsUnread && <Unread onRetry={p.onRetryDecisions}>{t('flow.decisionsUnreadable', { why: p.decisionsUnread })}</Unread>}
      {!p.loading && !p.error && p.turns === 0 && (
        <p className={styles.note}>
          {t('shared.noTurnsLastHour')}{' '}
          <Btn size="sm" onClick={() => p.go({ page: 'chat' })}>
            {t('flow.goChat')}
          </Btn>
        </p>
      )}
      <div className={styles.wrap}>
        <div className={styles.face}>
          {p.loading ? <Skel rows={3} shape="cards" /> : <DgFlow nodes={p.nodes} edges={p.edges} sel={p.sel} onPick={p.onPick} onStation={p.onStation} live={p.live} dead={p.dead} calm={p.calm} />}
        </div>
        <Sheet open={node != null} title={node ? t('flow.nodeTitle', { node: node.label }) : t('flow.legend.title')} head="none" dockFrom={1200} onClose={p.onClear}>
          {node ? <NodeDetail node={node} fails={p.failsOf(node.id)} approvals={p.approvals} go={p.go} onClear={p.onClear} /> : <Legend />}
        </Sheet>
      </div>
      <div className={styles.two}>{p.children}</div>
    </section>
  );
}

function Unread({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  const { t } = useTranslation('common');
  return (
    <p className={styles.note} role="status">
      {children}{' '}
      <Btn size="sm" icon="refresh" onClick={onRetry}>
        {t('actions.retry')}
      </Btn>
    </p>
  );
}

function NodeDetail({ node, fails, approvals, go, onClear }: { node: FlowNode; fails: FailRow[]; approvals: number; go: Go; onClear: () => void }) {
  const { t } = useTranslation(['diag', 'common']);
  const s = node.stat;
  const [p50 = '—', p50Unit] = s?.p50 == null ? [] : formatMs(s.p50).split(' ');
  return (
    <div className={styles.side}>
      <div className={styles.sideHead}>
        <b>{node.label}</b>
        <StatusLamp state={LAMP[node.state]} label={STATE_TEXT[node.state]} />
      </div>
      <div className={styles.band}>
        <ReadTick value={String(s?.count ?? 0)} label={t('shared.lastHour')} />
        <ReadTick value={String(s?.fail ?? 0)} label={t('common:status.failed')} tone={s?.fail ? 'bad' : 'ink'} />
        <ReadTick value={p50} unit={p50Unit} label={t('flow.p50')} tone="ink" />
      </div>
      {node.id === 'appr' && approvals > 0 && (
        <div className={styles.gr}>
          <span>{t('flow.approvals', { count: approvals })}</span>
          <Btn size="sm" onClick={() => go({ page: 'tasks' })}>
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
              <Btn size="sm" onClick={() => go({ page: 'diag', tab: 'turns', turn: f.turn_id })}>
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
          <Btn size="sm" go onClick={() => go({ page: 'settings', group: 'perm', item: 'tts' })}>
            {t('common:actions.goToSettings')}
          </Btn>
        )}
        <Btn size="sm" onClick={() => go({ page: 'diag', tab: 'turns' })}>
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
  return (
    <div className={styles.side}>
      <div className={styles.sideHead}>
        <b>{t('flow.legend.title')}</b>
      </div>
      {(['ok', 'fail', 'att', 'idle'] as const).map((st) => (
        <div key={st} className={styles.gr}>
          <StatusLamp state={LAMP[st]} label={STATE_TEXT[st]} />
          <span>{t(`flow.legend.${st}`)}</span>
        </div>
      ))}
      <p className={styles.note}>{t('flow.legend.note')}</p>
    </div>
  );
}
