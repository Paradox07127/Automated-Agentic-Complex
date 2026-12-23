// The page's foot (.a-foot): at the left 派发任务 / 新建定时任务, the F key hint for 补充说明 and a line on the editor; at
// the right the keys for the selection; the editor's 保存 is the one yellow key.
import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { stoppable, type Task } from '../../domain';
import type { Schedule } from '../../domain/schedules';
import { canContinue } from '../../features/task';
import { navigate } from '../../shell/nav';
import { Btn, IconBtn, InfoTip, Kbd } from '../../ui';
import type { EditDraft } from './draft';
import { isEnded, type TasksView } from './model';
import { noteSession } from './actions';
import { waitsOf } from './Papers';
import { isProposal } from './schedules';
import type { TaskDesk } from './useTaskDesk';
import styles from './Bar.module.css';

/** Whether F (补充说明) opens the note for a task still going: of those jobs.py resumes only one that waits on the user. */
export const canNote = (task: Task, view: TasksView) => task.source === 'role' && !!task.job_id && task.status === 'waiting_user' && !isEnded(view, task.id);

const DONE_OR_CUT = ['succeeded', 'failed', 'interrupted'];
/** Whether an ended task goes on with a note: her task from its last run, a coding task in its own session. */
const canGoOn = (task: Task, view: TasksView, stopped: boolean) =>
  stopped ? canContinue(task) : task.source === 'role' ? DONE_OR_CUT.includes(task.status) : !!noteSession(task, view.sessions);

interface BottomBarProps {
  empty: boolean;
  /** 派发任务 / 新建定时任务; null while 派发任务与定时任务 is off. */
  newKey: ReactNode;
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
  onGoChat: (conversationId: string) => void;
  onEdit: () => void;
  onRunNow: () => void;
  /** Why 立即运行 cannot run now; null when it can. */
  runOff: string | null;
  /** The schedule's run request is on its way. */
  runBusy: boolean;
  onDelete: () => void;
  /** The confirmed stop of the selected task is on its way. */
  stopping: boolean;
}

export function BottomBar(p: BottomBarProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const { task, desk, schedule } = p;
  let tip = '';
  let right: ReactNode = null;
  if (p.draft) {
    tip = t('bottom.tip');
    right = (
      <>
        <Btn variant="secondary" size="lg" tail="close" kbd="esc" onClick={p.onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="primary" size="lg" loading={p.busy} disabled={p.problem != null} disabledReason={p.problem ?? undefined} kbd={keyText('⌘↵')} onClick={p.onSubmit}>
          {p.draft.scheduleId ? t('common:actions.save') : t('bottom.saveSchedule')}
        </Btn>
      </>
    );
  } else if (task && desk.view) {
    const { view } = desk;
    const w = waitsOf(view, task);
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
      keys = [
        chat,
        trace,
        canGoOn(task, view, w.stopped) && (
          <Btn key="more" variant="secondary" size="lg" onClick={p.onNote}>
            {t('bottom.noteContinue')}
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
  const left = !p.draft && !p.empty && p.newKey;
  if (!left && !hint && !right && !tip) return null;
  return (
    <div className={styles.bot} role="group" aria-label={t('bottom.label')} data-tasks-bar="">
      {left}
      {hint && (
        <button type="button" className={styles.hint} data-stub="KeyHint" aria-label={t('bottom.note')} aria-keyshortcuts="F" onClick={p.onNote}>
          <Kbd>F</Kbd>
          {t('bottom.note')}
        </button>
      )}
      {tip && (
        <span className={styles.tip} title={tip}>
          {tip}
        </span>
      )}
      {right && <span className={styles.right}>{right}</span>}
    </div>
  );
}
