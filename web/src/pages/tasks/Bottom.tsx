// The bottom bar: 派发任务 / 新建定时任务 over the list, a line saying what the right-hand button does (none for a schedule:
// its delete dialog says what goes with it), then the actions for the selection (or 取消 / 派出去 · 保存 while editing).
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import type { Task } from '../../domain';
import type { Schedule } from '../../domain/schedules';
import { canContinue } from '../../features/task';
import { Btn, IconBtn, InfoTip } from '../../ui';
import type { EditDraft } from './draft';
import { stoppable } from './model';
import type { TasksTab } from './params';
import type { TaskDesk } from './useTaskDesk';
import styles from './Bar.module.css';

/** jobs.py resume takes a note only in these states. */
const RESUMABLE = ['interrupted', 'needs_review', 'failed', 'waiting_user', 'rejected'];

export function NewButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Btn variant="ghost" kbd={keyText('⌘N')} onClick={onClick}>
      {label}
    </Btn>
  );
}

export interface BottomBarProps {
  tab: TasksTab;
  empty: boolean;
  newLabel: string;
  onNew: () => void;
  draft: EditDraft | null;
  problem: string | null;
  busy: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  task: Task | null;
  desk: TaskDesk;
  dev: boolean;
  schedule: Schedule | null;
  onNote: () => void;
  onAgain: () => void;
  onGoChat: (conversationId: string) => void;
  onEdit: () => void;
  onRunNow: () => void;
  /** Why 立即运行 cannot run now; null when it can. */
  runOff: string | null;
  /** The schedule's run request is on its way. */
  runBusy: boolean;
  onDelete: () => void;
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
        <Btn variant="secondary" kbd="esc" onClick={p.onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="primary" kbd={keyText('⌘↵')} loading={p.busy} disabled={p.problem != null} disabledReason={p.problem ?? undefined} onClick={p.onSubmit}>
          {p.draft.scheduleId ? t('common:actions.save') : repeat ? t('bottom.saveSchedule') : t('bottom.dispatchNow')}
        </Btn>
      </>
    );
  } else if (task && desk.view && desk.actions) {
    const act = desk.actions.onTask(task);
    const ended = ['done', 'failed', 'stopped'].includes(desk.view.effective[task.id] ?? '');
    const session = desk.view.sessions.find((s) => s.task_id === task.id) ?? null;
    // A role task's topic is a link under its title; a coding task has none, so it keeps this key.
    const chat = task.conversation_id && task.source === 'code' ? <IconBtn icon="send" label={t('bottom.openInChat')} onClick={() => p.onGoChat(task.conversation_id!)} /> : null;
    const term =
      task.source === 'code' && session ? (
        <Btn variant="ghost" icon="ext" disabled={!!desk.nativeOff.jump} disabledReason={desk.nativeOff.jump} onClick={() => act({ kind: 'jump_terminal', sessionId: session.id })}>
          {t('bottom.jumpTerminal')}
        </Btn>
      ) : null;
    const trace = p.dev ? (
      <Btn variant="ghost" icon="history" onClick={() => act({ kind: 'open_timeline' })}>
        {t('common:nav.chatTurns')}
      </Btn>
    ) : null;
    const stopped = task.status === 'cancelled' || desk.view.stopped[task.id] != null;
    if (ended) {
      tip = t('bottom.tip.ended');
      const more = task.source === 'role' && !stopped && ['failed', 'rejected', 'interrupted'].includes(task.status) || (stopped && canContinue(task));
      right = (
        <>
          {chat}
          {term}
          {trace}
          {more && (
            <Btn variant="ghost" onClick={p.onNote}>
              {t('bottom.noteContinue')}
            </Btn>
          )}
          <Btn variant="ghost" tail="refresh" onClick={p.onAgain}>
            {t('bottom.again')}
          </Btn>
        </>
      );
    } else {
      const live = stoppable(task, desk.view) && !stopped;
      right = (
        <>
          {chat}
          {term}
          {trace}
          {task.source === 'role' && task.job_id && RESUMABLE.includes(task.status) && (
            <Btn variant="ghost" onClick={p.onNote}>
              {t('bottom.note')}
            </Btn>
          )}
          {live && (
            <>
              <InfoTip label={t('bottom.stopTip')}>{t('bottom.stopTipBody')}</InfoTip>
              <Btn variant="secondary" tail="close" onClick={() => act({ kind: 'stop' })}>
                {t('bottom.stop')}
              </Btn>
            </>
          )}
        </>
      );
    }
  } else if (schedule) {
    // Her unhandled proposal carries its own 编辑后再启用.
    const proposal = schedule.created_from === 'agent_proposal' && schedule.accepted_at == null;
    right = (
      <>
        <IconBtn icon="del" label={t('bottom.deleteSchedule')} onClick={p.onDelete} />
        {!proposal && (
          <Btn variant="ghost" onClick={p.onEdit}>
            {t('common:actions.edit')}
          </Btn>
        )}
        <Btn variant="ghost" tail="play" loading={p.runBusy} disabled={p.runOff != null} disabledReason={p.runOff ?? undefined} onClick={p.onRunNow}>
          {t('bottom.runNow')}
        </Btn>
      </>
    );
  }
  return (
    <div className={styles.bot} data-tasks-bar="">
      <span className={styles.left}>{!p.draft && !p.empty && <NewButton label={p.newLabel} onClick={p.onNew} />}</span>
      <span className={styles.tip}>{tip}</span>
      <span className={styles.right}>{right}</span>
    </div>
  );
}
