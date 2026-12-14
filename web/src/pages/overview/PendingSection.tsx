import { useTranslation } from 'react-i18next';
import type { PendingItem, Session, VisualStateKey } from '../../domain';
import { Empty, Region, StatusTag, type RegionSource } from '../../ui';
import { WhiteCapsule } from '../../ui/game';
import { DangerTag, DRow, Sec } from './Brief';
import { useNow, type Go } from './nav';
import { isExpired, KIND_LABEL } from './pending';
import styles from './Page.module.css';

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
  go: Go;
  onJumpSession: (session: Session) => void;
}

const ROW_STATE: Record<PendingItem['kind'], VisualStateKey> = { approval: 'awaiting_approval', question: 'awaiting_input', review: 'needs_review' };

const rowState = (item: PendingItem): VisualStateKey => (item.kind === 'question' && item.interaction_kind === 'approval' ? 'awaiting_approval' : ROW_STATE[item.kind]);

/** An external session's request jumps to its terminal; anything else opens its task on the tasks page. */
function openItem(p: PendingSectionProps, item: PendingItem) {
  const session = item.kind === 'approval' ? p.sessions.find((s) => s.id === item.session_id) : undefined;
  if (session && session.kind === 'ext') p.onJumpSession(session);
  else {
    const sel = item.task_id ?? session?.task_id;
    p.go(sel ? { page: 'tasks', sel } : { page: 'tasks' });
  }
}

/** 待处理：每项一行，行尾写它等什么（危险的标红）；这里不做决定，节尾去任务页处理。 */
export function PendingSection(p: PendingSectionProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { items, at } = p;
  const liveNow = useNow(items.length > 0 ? p.now : undefined, p.still ?? false, 1000);
  const now = items.length > 0 ? liveNow : p.now;
  const open = items.filter((x) => !isExpired(x, now, at));
  const loaded = p.q.data !== undefined;
  return (
    <div className={styles.need} data-nav-target="pending">
      <Sec title={t('common:status.pending')} count={loaded ? open.length : undefined}>
        <Region q={p.q} what={t('common:status.pending')} reserve={{ rows: 3 }} skel="rows" isEmpty={() => false}>
          {() =>
            open.length === 0 ? (
              <Empty inline title={t('pending.empty')} />
            ) : (
              <>
                <div className={styles.pRows}>
                  {open.map((item) => {
                    const danger = item.kind !== 'review' && item.dangerous;
                    const tag = <StatusTag state={rowState(item)} />;
                    return (
                      <DRow
                        key={item.id}
                        data-pending-row={item.id}
                        data-nav-target={`item-${item.id}`}
                        tone={danger ? 'danger' : undefined}
                        title={item.title}
                        sub={item.source}
                        label={t('pending.rowAria', { title: item.title, kind: KIND_LABEL[item.kind] })}
                        end={danger ? <DangerTag>{`${t('pending.danger')} │ ${t(rowState(item) === 'awaiting_input' ? 'common:status.awaitingAnswer' : 'common:status.awaitingApproval')}`}</DangerTag> : tag}
                        onClick={() => openItem(p, item)}
                      />
                    );
                  })}
                </div>
                <div className={styles.toTasks}>
                  <WhiteCapsule size="sm" icon="chev" label={t('pending.toTasks')} onClick={() => p.go({ page: 'tasks' })} />
                </div>
              </>
            )
          }
        </Region>
      </Sec>
    </div>
  );
}
