import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PendingItem, Question, Session, VisualStateKey } from '../../domain';
import { ApprovalCard, approvalView, QuestionBox } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { useDevMode } from '../../shell/devMode';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn, Empty, Fold, Paper, Receipt, Region, StatusTag, type RegionSource } from '../../ui';
import { ExpandRow } from '../../ui/game';
import { CompleteFx, GroupHead, useCellIn } from './MissionFx';
import { useNow, type Go } from './nav';
import { focusOf, isExpired, KIND_LABEL, leftAt, requestKey } from './pending';
import type { AnswerWord } from './useOverviewActions';
import styles from './Page.module.css';

/** Receipt of the last decision taken here; the focus item has already moved on. */
export interface DecidedReceipt {
  id: string;
  title: string;
  text: string;
  at: number;
}

export interface PendingSectionProps {
  /** The `/agent/snapshot` read the items come from. */
  q: RegionSource<unknown>;
  /** Already sorted with sortPending and without decided items. */
  items: PendingItem[];
  now: number;
  /** Snapshot time the seconds_left values were read at. */
  at: number;
  still?: boolean;
  sessions: Session[];
  receipt: DecidedReceipt | null;
  go: Go;
  /** The decisions settle once agentd has answered; the card's buttons stay off until then. `mode` only with a dispatch. */
  onApprove: (item: PendingItem & { kind: 'approval' }, decision: 'allow' | 'deny' | 'allow_session', mode?: string, reason?: string) => Promise<void>;
  /** A character approval (an interaction of kind approval) is decided with its one label. */
  onAnswer: (item: Question, label: AnswerWord) => Promise<void>;
  /** A question answered in place. */
  onReply: (item: Question, answers: Record<string, string[]>) => Promise<void>;
  onJumpSession: (session: Session) => void;
}


const ROW_STATE: Record<PendingItem['kind'], VisualStateKey> = { approval: 'awaiting_approval', question: 'awaiting_input', review: 'needs_review' };

const rowState = (item: PendingItem): VisualStateKey => (item.kind === 'question' && item.interaction_kind === 'approval' ? 'awaiting_approval' : ROW_STATE[item.kind]);

/** 01 待处理：「紧要」组头下，排在第一的那项是一张白纸卡，其余是可展开行，行尾黄块写状态；点开一行，它的卡放在行下。 */
export function PendingSection(p: PendingSectionProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { items, at } = p;
  const liveNow = useNow(items.length > 0 ? p.now : undefined, p.still ?? false, 1000);
  const now = items.length > 0 ? liveNow : p.now;
  const liveProps = now === p.now ? p : { ...p, now };
  const open = items.filter((x) => !isExpired(x, now, at));
  const focus = focusOf(items, now, at);
  const rest = focus ? open.filter((x) => x.id !== focus.id) : [];
  const loaded = p.q.data !== undefined;
  let body;
  if (!focus) {
    body = <Empty inline title={t('pending.empty')} />;
  } else {
    body = (
      <>
        {p.receipt && <DoneReceipt key={p.receipt.id} r={p.receipt} />}
        <GroupHead className={styles.grp} icon={<span className={styles.grpIc}>!!!</span>}>
          {t('pending.urgent')}
        </GroupHead>
        <Card key={requestKey(focus)} p={liveProps} item={focus} nav />
        {rest.map((item) => (
          <RowCell key={item.id} id={item.id}>
            <ExpandRow label={t('pending.rowAria', { title: item.title, kind: KIND_LABEL[item.kind] })} end={<StatusTag state={rowState(item)} />} body={<Card key={requestKey(item)} p={liveProps} item={item} />}>
              <span className={styles.rowT}>{item.title}</span>
              <span className={styles.rowS}>
                {KIND_LABEL[item.kind]} │ {item.source}
              </span>
            </ExpandRow>
          </RowCell>
        ))}
      </>
    );
  }
  return (
    <div className={styles.need} data-nav-target="pending" data-g="listBody">
      <Fold id="pending" variant="head" label={t('common:status.pending')} head={{ no: '01' }} count={loaded ? open.length : undefined} defaultOpen autoOpen={p.q.status === 'error' || open.length > 0}>
        {/* About the focus card's height, so the rows below do not jump when it lands. */}
        <Region q={p.q} what={t('common:status.pending')} reserve={{ height: 220 }} skel="cards" isEmpty={() => false}>
          {() => body}
        </Region>
      </Fold>
    </div>
  );
}

/** A pending card; it fades in as a mission cell. `nav`: the card is the item's landing target (an opened row's card has its row). */
function Card({ p, item, nav }: { p: PendingSectionProps; item: PendingItem; nav?: boolean }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const ref = useCellIn<HTMLDivElement>();
  return (
    <div ref={ref} className={styles.focus} data-item={item.id} data-nav-target={nav ? `item-${item.id}` : undefined} data-g="cell">
      <Paper priority={item.kind !== 'review' && item.dangerous ? 0 : 1} label={t('pending.paper', { title: item.title })}>
        <Focus {...p} item={item} />
      </Paper>
    </div>
  );
}

function RowCell({ id, children }: { id: string; children: ReactNode }) {
  const ref = useCellIn<HTMLDivElement>();
  return (
    <div ref={ref} className={styles.pRow} data-g="cell" data-pending-row={id} data-nav-target={`item-${id}`}>
      {children}
    </div>
  );
}

/** The receipt of a decision, entering as the task complete popup on its dark band. */
function DoneReceipt({ r }: { r: DecidedReceipt }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} className={styles.receipt} data-theme="dark">
      <CompleteFx root={ref} />
      <Receipt at={r.at}>
        {r.text} │ {r.title}
      </Receipt>
    </div>
  );
}

/** An external session jumps to its terminal; anything else opens the task. */
function openSession(p: PendingSectionProps, item: PendingItem) {
  const session = item.kind === 'approval' ? p.sessions.find((s) => s.id === item.session_id) : undefined;
  if (session && session.kind === 'ext') p.onJumpSession(session);
  else {
    const sel = item.task_id ?? session?.task_id;
    p.go(sel ? { page: 'tasks', sel } : { page: 'overview' });
  }
}

/** The card's content: approvals decide here, questions are answered here, reviews open their task. */
function Focus(p: PendingSectionProps & { item: PendingItem }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { item, now, at, go } = p;
  const dev = useDevMode();
  const plugins = usePlugins();
  const [busy, setBusy] = useState(false);
  const send = (decide: Promise<void>) => {
    setBusy(true);
    void decide.finally(() => setBusy(false));
  };
  if (item.kind === 'approval') {
    return (
      <ApprovalCard
        approval={{ ...item, seconds_left: leftAt(item, now, at) ?? item.seconds_left }}
        busy={busy}
        onDecide={(d, mode, reason) => send(p.onApprove(item, d, mode, reason))}
        onOpenSession={() => openSession(p, item)}
        onOpenTimeline={dev && item.trace_id ? () => go({ page: 'diag', tab: 'turns', turn: item.trace_id }) : undefined}
        details="fold"
      />
    );
  }
  const head = (
    <div className={styles.cardH}>
      <span className={styles.tag}>{KIND_LABEL[item.kind]}</span>
      <span className={styles.src}>{item.source}</span>
    </div>
  );
  if (item.kind === 'question' && item.interaction_kind === 'approval') {
    // The stack's view of the call: its preview, danger rule and session offer; its ⋯ actions belong to the stack.
    const view = { ...approvalView({ id: item.id, kind: 'question', at, item: { ...item, interaction_kind: 'approval', seconds_left: leftAt(item, now, at) } }), extra: [] };
    return <ApprovalCard view={view} busy={busy} onDecide={(d) => send(p.onAnswer(item, PROTOCOL.answers[d]))} />;
  }
  if (item.kind === 'question') {
    return (
      <>
        {head}
        <h4 className={styles.cardT}>{item.title}</h4>
        <QuestionBox question={{ ...item, seconds_left: leftAt(item, now, at) }} now={now} compact onAnswer={(a) => p.onReply(item, a)} />
      </>
    );
  }
  return (
    <>
      {head}
      <h4 className={styles.cardT}>{item.title}</h4>
      {item.verification_source === 'unverified' && <p className={styles.warnText}>{t('pending.unverified')}</p>}
      <div className={styles.btnRow}>
        <Btn variant="secondary" size="sm" tail="chev" onClick={() => go(resolveWorkRoute(plugins, { kind: 'item', id: item.id }))}>
          {t('pending.review')}
        </Btn>
      </div>
    </>
  );
}
