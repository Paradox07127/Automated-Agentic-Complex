// White decision papers inside a task's detail: approve a call, answer a question, the note a rejected version goes back with;
// and what a task waits on, which the detail and the foot bar both read.
import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDuration, isCodingReview, isReviewableDelivery, type Approval, type Delivery, type PendingItem, type Question, type Task } from '../../domain';
import { ApprovalCard, approvalView, QuestionBox } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { DECIDE_FAIL, RejectBox, type DecideFailCode, type TaskAction } from '../../features/task';
import i18next from '../../i18n';
import { Btn } from '../../ui';
import { RadioPill } from '../../ui/game';
import { pendingOf, type TasksView } from './model';
import styles from './Paper.module.css';

/** A version as the page says it: 第二版 (the language's own numerals up to ten, from tasks:papers.numerals), else 第 11 版. */
export function versionWord(version: number): string {
  const own = [...i18next.t('tasks:papers.numerals')];
  return i18next.t('tasks:papers.version', { n: own[version] ?? version });
}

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

interface AskPaperProps {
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

interface RejectPaperProps {
  review: Delivery;
  kernelName?: string | undefined;
  /** The note resumes a job, which can take the current kernel; a task with no job continues without that choice. */
  kernelSwitch: boolean;
  busy: boolean;
  onAction: (a: TaskAction) => void;
  onClose: () => void;
}

/** 驳回 from the foot bar: the note the version goes back with, which she continues from. */
export function RejectPaper({ review, kernelName, kernelSwitch, busy, onAction, onClose }: RejectPaperProps) {
  const { t } = useTranslation(['tasks', 'common']);
  return (
    <div className={styles.paper} data-depth="" data-theme="light">
      <h4>{t('papers.review.rejectTitle', { version: review.version })}</h4>
      <RejectBox kernelName={kernelName} kernelSwitch={kernelSwitch} busy={busy} onCancel={onClose} onSubmit={(note, useCurrentKernel) => onAction({ kind: 'reject', deliveryId: review.id, note, useCurrentKernel })} />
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

/** ↑↓ move between the options without picking one; a click, Space or ⏎ picks. */
function stepOptions(e: KeyboardEvent<HTMLDivElement>) {
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const dots = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const at = dots.indexOf(document.activeElement as HTMLElement);
  // The tasks page moves its list on ↑↓ from the document, also past the first and last option.
  e.preventDefault();
  e.stopPropagation();
  dots[Math.max(0, Math.min(dots.length - 1, at + step))]?.focus();
}

/** Her question: QuestionBox on paper; without `onCancel`, no 取消请求. */
export function QuestionPaper({ question, now, onAnswer, onCancel }: { question: Question; now: number; onAnswer: (a: Record<string, string[]>) => void | Promise<unknown>; onCancel?: (() => void) | undefined }) {
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-focus-card tabIndex={-1}>
      <QuestionBox question={question} now={now} onAnswer={onAnswer} onCancel={onCancel} />
    </div>
  );
}

/** The question her step waits on, under that step (.t-ask): the question and how long it has waited, one capsule per
 *  option, and a pick answers it. A question of several items, or one with no options to pick, is QuestionBox on the
 *  paper, without 取消请求. `shownPick` is drawn picked without being sent; the other options stay open. */
export function StepQuestion({ question, now, shownPick, onAnswer }: { question: Question; now: number; shownPick?: string | undefined; onAnswer: (a: Record<string, string[]>) => void | Promise<unknown> }) {
  const { t } = useTranslation('tasks');
  const [picked, setPicked] = useState<string | null>(null);
  const item = question.questions[0]!;
  if (question.questions.length > 1 || item.options.length === 0) return <QuestionPaper question={question} now={now} onAnswer={onAnswer} />;
  const pick = (label: string) => {
    if (picked) return;
    setPicked(label);
    void Promise.resolve(onAnswer({ [item.id]: [label] })).finally(() => setPicked(null));
  };
  return (
    <div className={styles.paper} data-depth="" data-theme="light" data-focus-card data-ask="" tabIndex={-1}>
      <h4 className={styles.ask}>
        {question.title}
        <small>{t('papers.waited', { time: formatDuration(Math.max(0, now - question.since)) })}</small>
      </h4>
      <div className={styles.opts} role="radiogroup" aria-label={question.title} onKeyDown={stepOptions}>
        {item.options.map((o) => (
          <RadioPill key={o.label} label={o.description ? t('papers.option', { label: o.label, description: o.description }) : o.label} checked={(picked ?? shownPick) === o.label} disabled={picked != null && picked !== o.label} onSelect={() => pick(o.label)} />
        ))}
      </div>
    </div>
  );
}
