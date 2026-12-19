// White decision papers inside a task's detail: approve a call, answer a question, the note a rejected version goes back with;
// and what a task waits on, which the detail and the foot bar both read.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isCodingReview, isReviewableDelivery, type Approval, type Delivery, type PendingItem, type Question, type Task } from '../../domain';
import { ApprovalCard, approvalView, QuestionBox } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { DECIDE_FAIL, RejectBox, type DecideFailCode, type TaskAction } from '../../features/task';
import { Btn } from '../../ui';
import { pendingOf, type TasksView } from './model';
import styles from './Paper.module.css';

/** A broker approval, or a role's exact-call approval (an interaction of kind approval). */
export type AskItem = Approval | (Question & { interaction_kind: 'approval' });

export type Verdict = 'allow' | 'allow_session' | 'deny';

export const isAsk = (p: PendingItem): p is AskItem => p.kind === 'approval' || (p.kind === 'question' && p.interaction_kind === 'approval');
const isQuestion = (p: PendingItem): p is Question => p.kind === 'question' && p.interaction_kind !== 'approval';

/** What `task` waits on: its open approvals and questions, the version to review, a coding result to accept. */
export function waitsOf(view: TasksView, task: Task) {
  const stopped = task.status === 'cancelled' || view.stopped[task.id] != null;
  const open = stopped ? [] : pendingOf(view, task.id).filter((p) => !p.resolved);
  const deliveries = view.deliveries.filter((d) => d.task_id === task.id).sort((a, b) => a.version - b.version);
  const latest = deliveries.at(-1) ?? null;
  const eff = view.effective[task.id] ?? 'running';
  const review = latest && latest.id === task.delivery?.id && isReviewableDelivery(latest, task) && eff === 'waiting' ? latest : null;
  return { stopped, asks: open.filter(isAsk), questions: open.filter(isQuestion), deliveries, latest, review, codeReview: !stopped && isCodingReview(task) };
}

/** The option a role approval's answer names: its own 允许 / 拒绝 label, or `allow_session`. */
export function askAnswer(q: Question, v: Verdict): Record<string, string[]> {
  const item = q.questions[0]!;
  const labels = item.options.map((o) => o.label);
  const pick = v === 'allow_session' ? 'allow_session' : (labels.find((l) => (v === 'allow' ? /允许/.test(l) && !/都/.test(l) : /拒绝/.test(l))) ?? PROTOCOL.answers[v]);
  return { [item.id]: [pick] };
}

export interface AskPaperProps {
  item: AskItem;
  /** 「1/3」 when more decisions wait behind this one. */
  position?: { index: number; total: number } | undefined;
  /** Settles once agentd has answered; the card's buttons stay off until then. */
  onDecide: (verdict: Verdict, mode?: string, reason?: string) => Promise<unknown>;
  onOpenSession?: (() => void) | undefined;
  sessionReason?: string | undefined;
  onOpenTimeline?: (() => void) | undefined;
}

/** The approval card on paper, as every approval in the main window reads: the call, its rule in words, 详情 │ 拒绝 │ 批准. */
export function AskPaper({ item, position, onDecide, onOpenSession, sessionReason, onOpenTimeline }: AskPaperProps) {
  const [busy, setBusy] = useState(false);
  const send = (v: Verdict, mode?: string, reason?: string) => {
    setBusy(true);
    void onDecide(v, mode, reason).finally(() => setBusy(false));
  };
  const links = { onOpenSession, sessionReason, onOpenTimeline };
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-warn={item.dangerous || undefined}>
      {item.kind === 'approval' ? (
        <ApprovalCard approval={item} position={position} busy={busy} onDecide={send} {...links} />
      ) : (
        // A role call's preview and danger rule; its ⋯ actions belong to the desktop stack.
        <ApprovalCard view={{ ...approvalView({ id: item.id, kind: 'question', at: item.since, item }), extra: [] }} position={position} busy={busy} onDecide={(v) => send(v)} />
      )}
    </div>
  );
}

export interface RejectPaperProps {
  review: Delivery;
  kernelName?: string | undefined;
  busy: boolean;
  onAction: (a: TaskAction) => void;
  onClose: () => void;
}

/** 驳回 from the foot bar: the note the version goes back with, which she continues from. */
export function RejectPaper({ review, kernelName, busy, onAction, onClose }: RejectPaperProps) {
  const { t } = useTranslation(['tasks', 'common']);
  return (
    <div className={styles.paper} data-depth="" data-theme="light">
      <h4>{t('papers.review.rejectTitle', { version: review.version })}</h4>
      <RejectBox kernelName={kernelName} busy={busy} onCancel={onClose} onSubmit={(note, useCurrentKernel) => onAction({ kind: 'reject', deliveryId: review.id, note, useCurrentKernel })} />
    </div>
  );
}

/** Why the last accept or reject did not go through, and the step that fixes it. */
export function DecideFail({ code, onAction }: { code: DecideFailCode; onAction: (a: TaskAction) => void }) {
  const fail = DECIDE_FAIL[code];
  return (
    <p className={styles.err} role="alert">
      {fail.text}
      {fail.next && fail.action && (
        <>
          {' '}
          <Btn size="sm" variant="text" onClick={() => fail.action && onAction(fail.action)}>
            {fail.next}
          </Btn>
        </>
      )}
    </p>
  );
}

/** Her question: QuestionBox on paper. */
export function QuestionPaper({ question, now, onAnswer, onCancel }: { question: Question; now: number; onAnswer: (a: Record<string, string[]>) => void | Promise<unknown>; onCancel: () => void }) {
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-focus-card tabIndex={-1}>
      <QuestionBox question={question} now={now} onAnswer={onAnswer} onCancel={onCancel} />
    </div>
  );
}
