// The page's foot (.a-foot): at the left 派发任务 / 新建定时任务, the F key hint for 补充说明 and a line on the editor; at
// the right the keys for the selection; the editor's 保存 is the one yellow key.
import { Fragment, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { isEnded, type Task } from '../../domain';
import type { Timed } from '../../domain/timed';
import { canContinue } from '../../features/task';
import { navigate } from '../../shell/nav';
import { Btn, IconBtn, InfoTip, Kbd } from '../../ui';
import type { EditDraft } from './draft';
import type { TaskDesk } from './useTaskDesk';
import styles from './Bar.module.css';

/** Whether F (补充说明) opens the note for a task still open; a coding engine's has its session's own field in the detail. */
export const canNote = (task: Task) => task.engine === null && !isEnded(task);

interface BottomBarProps {
  empty: boolean;
  /** 派发任务 / 新建定时任务 / 新建提醒; null where nothing can be added. */
  newKey: ReactNode;
  draft: EditDraft | null;
  problem: string | null;
  busy: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  task: Task | null;
  desk: TaskDesk;
  dev: boolean;
  schedule: Timed | null;
  /** The keys of the coding session in the detail. */
  sessionKeys: ReactNode;
  onStop: () => void;
  onNote: () => void;
  onGoChat: (conversationId: string) => void;
  onEdit: () => void;
  onRunNow: () => void;
  /** Why 立即运行 cannot run now; null when it can. */
  runOff: string | null;
  /** The schedule's run request is on its way. */
  runBusy: boolean;
  onDelete: (e: MouseEvent) => void;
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
        <Btn variant="secondary" size="lg" tail="close" onClick={p.onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn variant="primary" size="lg" loading={p.busy} disabled={p.problem != null} disabledReason={p.problem ?? undefined} kbd={keyText('⌘↵')} onClick={p.onSubmit}>
          {p.draft.id ? t('common:actions.save') : t('bottom.saveSchedule')}
        </Btn>
      </>
    );
  } else if (task && desk.view) {
    const { view } = desk;
    // A role task's topic is a link under its title; a coding task has none, so it keeps this key.
    const chat = task.conversation_id && task.engine ? <IconBtn key="chat" icon="send" label={t('bottom.openInChat')} onClick={() => p.onGoChat(task.conversation_id!)} /> : null;
    // 对话轮次 selects a turn by its run id; without one, the turn list.
    const trace = p.dev ? (
      <Btn key="trace" variant="ghost" size="lg" icon="history" onClick={() => navigate({ page: 'diag', tab: 'turns', turn: task.run_id ?? undefined })}>
        {t('common:nav.chatTurns')}
      </Btn>
    ) : null;
    let keys: ReactNode[];
    const session = view.sessions.find((s) => s.id === task.session_id);
    if (isEnded(task)) {
      keys = [
        chat,
        trace,
        // A session of the user's own has its field in the detail.
        canContinue(task) && (!task.engine || (session && !session.archived && session.id !== task.id)) && (
          <Btn key="more" variant="secondary" size="lg" onClick={p.onNote}>
            {t('bottom.noteContinue')}
          </Btn>
        ),
      ];
    } else {
      keys = [
        chat,
        trace,
        <Fragment key="stop">
          <InfoTip label={t('bottom.stopTip')}>{t(canContinue(task) ? 'bottom.stopTipBodyResume' : 'bottom.stopTipBody')}</InfoTip>
          <Btn variant="secondary" size="lg" tail="close" loading={p.stopping} onClick={p.onStop}>
            {t('bottom.stop')}
          </Btn>
        </Fragment>,
      ];
    }
    const shown = keys.filter(Boolean);
    right = shown.length ? <>{shown}</> : null;
  } else if (p.sessionKeys) {
    right = p.sessionKeys;
  } else if (schedule) {
    right = (
      <>
        <IconBtn key={schedule.id} icon="del" label={schedule.does === 'work' ? t('bottom.deleteSchedule') : t('reminders.cancel', { text: schedule.text })} onClick={p.onDelete} />
        <Btn variant="ghost" size="lg" onClick={p.onEdit}>
          {t('common:actions.edit')}
        </Btn>
        {schedule.does === 'work' && (
          <Btn variant="secondary" size="lg" tail="play" loading={p.runBusy} disabled={p.runOff != null} disabledReason={p.runOff ?? undefined} onClick={p.onRunNow}>
            {t('bottom.runNow')}
          </Btn>
        )}
      </>
    );
  }
  const hint = !p.draft && !!task && canNote(task);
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
