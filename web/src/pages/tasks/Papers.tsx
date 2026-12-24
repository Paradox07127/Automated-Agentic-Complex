// White decision papers inside a task's detail: approve a call, answer a question; and what a task waits on, which the detail
// and the foot bar both read.
import { useState } from 'react';
import { type Question, type Task, versionOf } from '../../domain';
import { ApprovalCard, QuestionBox, roleView } from '../../features/approval';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import type { Verdict } from './actions';
import { isAsk, pendingOf, type AskItem, type TasksView } from './model';
import styles from './Paper.module.css';

/** A version as the page says it: 第二版 (the language's own numerals up to ten, from tasks:papers.numerals), else 第 11 版. */
export function versionWord(version: number): string {
  const own = [...i18next.t('tasks:papers.numerals')];
  return i18next.t('tasks:papers.version', { n: own[version] ?? version });
}

/** What `task` waits on: its open approvals and questions; and its latest version. */
export function waitsOf(view: TasksView, task: Task) {
  const stopped = task.status === 'cancelled' || view.stopped[task.id] != null;
  const open = stopped ? [] : pendingOf(view, task.id);
  const latest = view.deliveries.filter((d) => d.task_id === task.id).sort((a, b) => b.version - a.version)[0] ?? null;
  return { stopped, asks: open.filter(isAsk), questions: open.filter((p): p is Question => p.kind === 'question' && !isAsk(p)), latest };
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
    <div className={styles.paper} data-theme="light" data-warn={item.dangerous || undefined}>
      {item.kind === 'approval' ? (
        <ApprovalCard approval={item} position={position} busy={busy} onDecide={send} {...links} />
      ) : (
        <ApprovalCard view={roleView(item)} position={position} busy={busy} onDecide={(v) => send(v)} />
      )}
    </div>
  );
}

/** 设置 › 权限's row of the folders a task may read. */
export const openScopes = () => navigate({ page: 'features', item: 'scope' });

/** Her question: QuestionBox on paper. Without `onCancel` it is the one her step waits on: no 取消请求, and one item with
 *  options takes the step's small capsules. */
export function QuestionPaper({ question, now, onAnswer, onCancel }: { question: Question; now: number; onAnswer: (a: Record<string, string[]>) => Promise<unknown>; onCancel?: (() => void) | undefined }) {
  const compact = !onCancel && question.questions.length === 1 && question.questions[0]!.options.length > 0;
  return (
    <div className={styles.paper} data-theme="light" data-ask={compact || undefined} tabIndex={-1}>
      <QuestionBox key={versionOf(question)} question={question} now={now} onAnswer={onAnswer} onCancel={onCancel} compact={compact} />
    </div>
  );
}
