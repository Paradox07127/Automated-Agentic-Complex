import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatDuration, formatRemaining, sortPending, type Approval, type Delivery, type PendingItem, type Question } from '../../domain';
import i18next from '../../i18n';
import { Btn, ErrBar } from '../../ui';
import { DecisionBar } from '../approval';
import { labelTable } from '../labelTable';
import { RejectBox } from './RejectBox';
import type { TaskAction } from './TaskDetail';
import styles from './TaskNeeds.module.css';

/** Delivery decision failure codes and their copy (deliveries.py:240-283, http.py:42-43,64). */
const DECIDE_FAIL_CODES = [
  'task_not_reviewable',
  'delivery_superseded',
  'delivery_already_decided',
  'delivery_scope_revoked',
  'invalid_delivery_revision',
  'delivery_version_changed',
  'delivery_revoked',
  'unknown_delivery',
  'unknown_task',
  'invalid_canonical_task',
  'invalid_delivery_payload',
] as const;
export type DecideFailCode = (typeof DECIDE_FAIL_CODES)[number];

const DECIDE_NEXT: Partial<Record<DecideFailCode, { next: 'seeLatest' | 'viewLatest' | 'permSettings'; action: TaskAction }>> = {
  delivery_superseded: { next: 'seeLatest', action: { kind: 'open_latest' } },
  delivery_scope_revoked: { next: 'permSettings', action: { kind: 'open_settings', group: 'perm', item: 'scope' } },
  invalid_delivery_revision: { next: 'viewLatest', action: { kind: 'open_latest' } },
  delivery_version_changed: { next: 'viewLatest', action: { kind: 'open_latest' } },
};

export const DECIDE_FAIL: Record<DecideFailCode, { text: string; next?: string; action?: TaskAction }> = labelTable(DECIDE_FAIL_CODES, (code) => {
  const then = DECIDE_NEXT[code];
  const text = i18next.t(`features:task.decideFail.${code}`);
  return then ? { text, next: i18next.t(`features:task.decideNext.${then.next}`), action: then.action } : { text };
});

export interface TaskNeedsProps {
  /** 等决定的那一版 */
  review: Delivery | null;
  /** 该任务未处理的审批和提问 */
  pending: PendingItem[];
  now: number;
  kernelName?: string;
  decideFail?: DecideFailCode | null;
  /** 正在提交决定 */
  busy?: boolean;
  /** 打开时就展开补充要求框 */
  rejecting?: boolean;
  onAction?: (action: TaskAction) => void;
}

/** "需要你做的" block on top of the detail: review decision, or the approval / question shortcut. */
export function TaskNeeds({ review, pending, now, kernelName, decideFail, busy, rejecting = false, onAction }: TaskNeedsProps) {
  const { t } = useTranslation(['features', 'common']);
  const [rej, setRej] = useState(rejecting);
  const approvals = sortPending(pending.filter((p): p is Approval => p.kind === 'approval' && !p.resolved));
  const questions = pending.filter((p): p is Question => p.kind === 'question' && !p.resolved);
  const blocks = [];
  if (approvals.length > 0) {
    const first = approvals[0] as Approval;
    const danger = approvals.filter((a) => a.dangerous).length;
    blocks.push(
      <DecisionBar
        key="approval"
        kind="approval"
        title={first.title}
        meta={`${t('task.needs.approvalsMeta', { count: approvals.length, remaining: formatRemaining(first.seconds_left) })}${danger > 0 ? ` │ ${t('task.needs.dangerCount', { count: danger })}` : ''}`}
        primary={{ label: t('task.needs.goApprove'), onClick: () => onAction?.({ kind: 'open_pending', pendingId: first.id }) }}
      />,
    );
  }
  questions.forEach((q, i) => {
    blocks.push(
      <DecisionBar
        key={q.id}
        kind="question"
        title={q.title}
        meta={`${formatRemaining(q.seconds_left)} │ ${t('approval.wait.text', { duration: formatDuration(now - q.since) })}`}
        secondaryEmphasis={approvals.length > 0 || i > 0}
        primary={{ label: t('task.needs.goAnswer'), onClick: () => onAction?.({ kind: 'open_pending', pendingId: q.id }) }}
      />,
    );
  });
  if (review) {
    const opened = review.artifacts.filter((a) => a.opened).length;
    const fail = decideFail ? DECIDE_FAIL[decideFail] : null;
    blocks.push(
      <div key="review" className={styles.review}>
        <DecisionBar
          kind="review"
          title={t('task.needs.reviewTitle', { version: review.version })}
          meta={
            <>
              {t(review.verification_source === 'auto' ? 'delivery.verify.auto' : 'shared.unverified')}
              {opened < review.artifacts.length && (
                <>
                  {' │ '}
                  <Trans t={t} i18nKey="delivery.list.opened" values={{ opened, total: review.artifacts.length }} components={{ num: <span className="num" /> }} />
                </>
              )}
            </>
          }
          secondaryEmphasis={approvals.length > 0 || questions.length > 0}
          primary={{ label: t('task.needs.accept'), loading: busy && !rej, onClick: () => onAction?.({ kind: 'accept', deliveryId: review.id }) }}
          secondary={[{ label: t(rej ? 'task.needs.hideNote' : 'task.needs.rejectThis'), onClick: () => setRej(!rej) }]}
        />
        {fail && (
          <ErrBar
            message={fail.text}
            extra={
              fail.next && fail.action ? (
                <Btn size="sm" variant="ghost" onClick={() => fail.action && onAction?.(fail.action)}>
                  {fail.next}
                </Btn>
              ) : undefined
            }
          />
        )}
        {rej && (
          <div className={styles.reject}>
            <RejectBox
              kernelName={kernelName}
              busy={busy}
              onCancel={() => setRej(false)}
              onSubmit={(note, useCurrentKernel) => onAction?.({ kind: 'reject', deliveryId: review.id, note, useCurrentKernel })}
            />
          </div>
        )}
      </div>,
    );
  }
  if (blocks.length === 0) return null;
  return (
    <section className={styles.root} aria-label={t('common:status.pending')}>
      {blocks}
    </section>
  );
}
