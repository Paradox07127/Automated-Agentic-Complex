// The page's foot bar, drawn only when there is something on it: 派发任务 / 新建定时任务 and a line saying what the right-hand
// key does at the left; at the right the secondary keys for the selection, then at most one yellow key, the decision it waits
// on (accept a version, accept a coding result, send the editor). Approvals and questions keep their yellow key on their card.
import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { keyText } from '../../bridge/platformText';
import { stoppable, type Task } from '../../domain';
import type { Schedule } from '../../domain/schedules';
import { canContinue } from '../../features/task';
import { Btn, IconBtn, InfoTip } from '../../ui';
import { FootBar, YellowKey } from '../../ui/game';
import type { EditDraft } from './draft';
import type { TasksTab } from './params';
import { waitsOf } from './Papers';
import type { TaskDesk } from './useTaskDesk';
import styles from './Bar.module.css';

/** jobs.py resume takes a note only in these states. */
const RESUMABLE = ['interrupted', 'needs_review', 'failed', 'waiting_user', 'rejected'];

/** The editor for a new task or schedule, as ⌘N opens it. */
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
        <Btn variant="secondary" kbd="esc" onClick={p.onCancel}>
          {t('common:actions.cancel')}
        </Btn>
        <YellowKey
          label={p.draft.scheduleId ? t('common:actions.save') : repeat ? t('bottom.saveSchedule') : t('bottom.dispatchNow')}
          icon={repeat || p.draft.scheduleId ? 'check' : 'send'}
          busy={p.busy}
          disabled={p.problem != null}
          disabledReason={p.problem ?? undefined}
          shortcut={keyText('⌘↵')}
          onClick={p.onSubmit}
        />
      </>
    );
  } else if (task && desk.view && desk.actions) {
    const act = desk.actions.onTask(task);
    const w = waitsOf(desk.view, task);
    const ended = ['done', 'failed', 'stopped'].includes(desk.view.effective[task.id] ?? '');
    // An approval or question on its card holds the screen's yellow key; then accepting waits as a secondary key.
    const quiet = w.asks.length + w.questions.length > 0;
    const accept = (label: string, onClick: () => void) =>
      quiet ? (
        <Btn variant="secondary" disabled={desk.busy} disabledReason={t('papers.review.submitting')} onClick={onClick}>
          {label}
        </Btn>
      ) : (
        <YellowKey label={label} icon="check" busy={desk.busy} onClick={onClick} />
      );
    const decision = w.review ? (
      <>
        <Btn variant="secondary" aria-expanded={p.reject} onClick={p.onReject}>
          {p.reject ? t('papers.review.collapse') : t('papers.review.reject')}
        </Btn>
        {accept(t('papers.review.accept', { version: w.review.version }), () => act({ kind: 'accept', deliveryId: w.review!.id }))}
      </>
    ) : w.codeReview ? (
      <>
        <Btn variant="secondary" disabled={desk.busy} disabledReason={t('papers.review.submitting')} onClick={() => void desk.actions!.review(task, 'reject')}>
          {t('common:actions.reject')}
        </Btn>
        {accept(t('papers.code.accept'), () => void desk.actions!.review(task, 'accept'))}
      </>
    ) : null;
    if (w.review) tip = t('papers.review.help');
    // A role task's topic is a link under its title; a coding task has none, so it keeps this key.
    const chat = task.conversation_id && task.source === 'code' ? <IconBtn key="chat" icon="send" label={t('bottom.openInChat')} onClick={() => p.onGoChat(task.conversation_id!)} /> : null;
    const trace = p.dev ? (
      <Btn key="trace" variant="ghost" icon="history" onClick={() => act({ kind: 'open_timeline' })}>
        {t('common:nav.chatTurns')}
      </Btn>
    ) : null;
    let keys: ReactNode[];
    if (ended) {
      if (p.dev) tip = t('bottom.tip.ended');
      const more = (task.source === 'role' && !w.stopped && ['failed', 'rejected', 'interrupted'].includes(task.status)) || (w.stopped && canContinue(task));
      keys = [
        chat,
        trace,
        more && (
          <Btn key="more" variant="secondary" onClick={p.onNote}>
            {t('bottom.noteContinue')}
          </Btn>
        ),
        p.dev && p.onAgain && (
          <Btn key="again" variant="ghost" tail="refresh" onClick={p.onAgain}>
            {t('bottom.again')}
          </Btn>
        ),
      ];
    } else {
      const live = stoppable(task, desk.view) && !w.stopped;
      keys = [
        chat,
        trace,
        task.source === 'role' && task.job_id && RESUMABLE.includes(task.status) && (
          <Btn key="note" variant="ghost" onClick={p.onNote}>
            {t('bottom.note')}
          </Btn>
        ),
        live && (
          <Fragment key="stop">
            <InfoTip label={t('bottom.stopTip')}>{t('bottom.stopTipBody')}</InfoTip>
            <Btn variant="secondary" tail="close" onClick={() => act({ kind: 'stop' })}>
              {t('bottom.stop')}
            </Btn>
          </Fragment>
        ),
        decision && <Fragment key="decision">{decision}</Fragment>,
      ];
    }
    const shown = keys.filter(Boolean);
    right = shown.length ? <>{shown}</> : null;
  } else if (schedule) {
    // Her unhandled proposal carries its own 删除 and 编辑后再启用.
    const proposal = schedule.created_from === 'agent_proposal' && schedule.accepted_at == null;
    right = (
      <>
        {!proposal && (
          <>
            <IconBtn icon="del" label={t('bottom.deleteSchedule')} onClick={p.onDelete} />
            <Btn variant="ghost" onClick={p.onEdit}>
              {t('common:actions.edit')}
            </Btn>
          </>
        )}
        <Btn variant="secondary" tail="play" loading={p.runBusy} disabled={p.runOff != null} disabledReason={p.runOff ?? undefined} onClick={p.onRunNow}>
          {t('bottom.runNow')}
        </Btn>
      </>
    );
  }
  const left = !p.draft && !p.empty ? p.onNew : undefined;
  if (!left && !right && !tip) return null;
  return (
    <div className={styles.bot} data-tasks-bar="">
      <FootBar
        label={t('bottom.label')}
        hint={
          <span className={styles.left}>
            {left && <NewButton label={p.newLabel} onClick={left} />}
            {tip && (
              <span className={styles.tip} title={tip}>
                {tip}
              </span>
            )}
          </span>
        }
        actions={right}
      />
    </div>
  );
}
