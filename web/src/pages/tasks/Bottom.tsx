// The page's foot (.a-foot): at the left 派发任务 / 新建定时任务, the F key hint for 补充说明 and a line on the editor; at
// the right the secondary keys for the selection, then at most one yellow key, the decision it waits on (accept a version,
// accept a coding result, send the editor). An approval keeps the yellow key on its card.
import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { stoppable, type Task } from '../../domain';
import type { Schedule } from '../../domain/schedules';
import { canContinue } from '../../features/task';
import { navigate } from '../../shell/nav';
import { Btn, IconBtn, InfoTip } from '../../ui';
import { KeyHint } from '../../ui/game';
import type { EditDraft } from './draft';
import { isEnded, type TasksView } from './model';
import { versionWord, waitsOf } from './Papers';
import { isProposal } from './schedules';
import type { TaskDesk } from './useTaskDesk';
import styles from './Bar.module.css';

/** jobs.py resume takes a note only in these states. */
const RESUMABLE = ['interrupted', 'needs_review', 'failed', 'waiting_user', 'rejected'];

/** Whether F (补充说明) opens the note for a task still going: agentd resumes a role job with a note only in RESUMABLE. */
export const canNote = (task: Task, view: TasksView) => task.source === 'role' && !!task.job_id && RESUMABLE.includes(task.status) && !isEnded(view, task.id);

/** The editor for a new task or schedule, as ⌘N opens it. */
export function NewButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Btn variant="ghost" size="lg" go kbd={keyText('⌘N')} data-new="" onClick={onClick}>
      {label}
    </Btn>
  );
}

interface BottomBarProps {
  empty: boolean;
  newLabel: string;
  /** Absent while 派发任务与定时任务 is off. */
  onNew?: (() => void) | undefined;
  draft: EditDraft | null;
  problem: string | null;
  busy: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  task: Task | null;
  desk: TaskDesk;
  dev: boolean;
  schedule: Schedule | null;
  onStop: () => void;
  onNote: () => void;
  /** Absent when the page cannot create a task. */
  onAgain?: (() => void) | undefined;
  onGoChat: (conversationId: string) => void;
  onEdit: () => void;
  onRunNow: () => void;
  /** Why 立即运行 cannot run now; null when it can. */
  runOff: string | null;
  /** The schedule's run request is on its way. */
  runBusy: boolean;
  onDelete: () => void;
  /** The note a rejected version goes back with is open in the detail. */
  reject: boolean;
  /** The confirmed stop of the selected task is on its way. */
  stopping: boolean;
  onReject: () => void;
}

export function BottomBar(p: BottomBarProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const { task, desk, schedule } = p;
  let tip = '';
  let right: ReactNode = null;
  if (p.draft) {
    const repeat = p.draft.when === 'repeat';
    tip = repeat ? t('bottom.tip.repeat') : t('bottom.tip.now');
    right = (
      <>
        <Btn variant="secondary" size="lg" tail="close" kbd="esc" onClick={p.onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="primary" size="lg" loading={p.busy} disabled={p.problem != null} disabledReason={p.problem ?? undefined} kbd={keyText('⌘↵')} onClick={p.onSubmit}>
          {p.draft.scheduleId ? t('common:actions.save') : repeat ? t('bottom.saveSchedule') : t('bottom.dispatchNow')}
        </Btn>
      </>
    );
  } else if (task && desk.view && desk.actions) {
    const { view, actions } = desk;
    const w = waitsOf(view, task);
    const { review, codeReview } = w;
    // An approval on its card holds the screen's yellow key; then accepting waits as a dark key. A question does not.
    const yellow = w.asks.length === 0 ? 'primary' : 'secondary';
    const decision = review ? (
      <Fragment key="decision">
        <Btn variant="secondary" size="lg" tail="close" aria-expanded={p.reject} onClick={p.onReject}>
          {p.reject ? t('papers.review.collapse') : t('papers.review.reject')}
        </Btn>
        <Btn variant={yellow} size="lg" loading={desk.busy} onClick={() => void actions.accept(task, review)}>
          {t('papers.review.accept', { version: versionWord(review.version) })}
        </Btn>
      </Fragment>
    ) : codeReview ? (
      <Fragment key="decision">
        <Btn variant="secondary" size="lg" tail="close" disabled={desk.busy} disabledReason={t('papers.review.submitting')} onClick={() => void actions.review(codeReview, 'reject')}>
          {t('common:actions.reject')}
        </Btn>
        <Btn variant={yellow} size="lg" loading={desk.busy} onClick={() => void actions.review(codeReview, 'accept')}>
          {t('papers.code.accept')}
        </Btn>
      </Fragment>
    ) : null;
    // A role task's topic is a link under its title; a coding task has none, so it keeps this key.
    const chat = task.conversation_id && task.source === 'code' ? <IconBtn key="chat" icon="send" label={t('bottom.openInChat')} onClick={() => p.onGoChat(task.conversation_id!)} /> : null;
    // 对话轮次 selects a turn by its run id; without one, the turn list.
    const trace = p.dev ? (
      <Btn key="trace" variant="ghost" size="lg" icon="history" onClick={() => navigate({ page: 'diag', tab: 'turns', turn: view.activeRuns[task.id]?.run_id ?? task.run_id ?? undefined })}>
        {t('common:nav.chatTurns')}
      </Btn>
    ) : null;
    let keys: ReactNode[];
    if (isEnded(view, task.id)) {
      if (p.dev) tip = t('bottom.tip.ended');
      const more = (task.source === 'role' && !w.stopped && ['failed', 'rejected', 'interrupted'].includes(task.status)) || (w.stopped && canContinue(task));
      keys = [
        chat,
        trace,
        more && (
          <Btn key="more" variant="secondary" size="lg" onClick={p.onNote}>
            {t('bottom.noteContinue')}
          </Btn>
        ),
        p.dev && p.onAgain && (
          <Btn key="again" variant="ghost" size="lg" tail="refresh" onClick={p.onAgain}>
            {t('bottom.again')}
          </Btn>
        ),
      ];
    } else {
      keys = [
        chat,
        trace,
        stoppable(task, view) && !w.stopped && (
          <Fragment key="stop">
            <InfoTip label={t('bottom.stopTip')}>{t(canContinue(task) ? 'bottom.stopTipBodyResume' : 'bottom.stopTipBody')}</InfoTip>
            <Btn variant="secondary" size="lg" tail="close" loading={p.stopping} onClick={p.onStop}>
              {t('bottom.stop')}
            </Btn>
          </Fragment>
        ),
        decision,
      ];
    }
    const shown = keys.filter(Boolean);
    right = shown.length ? <>{shown}</> : null;
  } else if (schedule) {
    // Her unhandled proposal carries its own 删除 and 编辑后再启用.
    right = (
      <>
        {!isProposal(schedule) && (
          <>
            <IconBtn icon="del" label={t('bottom.deleteSchedule')} onClick={p.onDelete} />
            <Btn variant="ghost" size="lg" onClick={p.onEdit}>
              {t('common:actions.edit')}
            </Btn>
          </>
        )}
        <Btn variant="secondary" size="lg" tail="play" loading={p.runBusy} disabled={p.runOff != null} disabledReason={p.runOff ?? undefined} onClick={p.onRunNow}>
          {t('bottom.runNow')}
        </Btn>
      </>
    );
  }
  const hint = !p.draft && !!task && !!desk.view && canNote(task, desk.view);
  const left = !p.draft && !p.empty ? p.onNew : undefined;
  if (!left && !hint && !right && !tip) return null;
  return (
    <div className={styles.bot} role="group" aria-label={t('bottom.label')} data-tasks-bar="">
      {left && <NewButton label={p.newLabel} onClick={left} />}
      {hint && <KeyHint keyCap="F" label={t('bottom.note')} onClick={p.onNote} />}
      {tip && (
        <span className={styles.tip} title={tip}>
          {tip}
        </span>
      )}
      {right && <span className={styles.right}>{right}</span>}
    </div>
  );
}
