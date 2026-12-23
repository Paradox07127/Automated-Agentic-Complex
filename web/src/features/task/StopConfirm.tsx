import { useTranslation } from 'react-i18next';
import type { Task } from '../../domain';
import i18next from '../../i18n';
import { Confirm } from '../../shell/feedback';

/** A stopped character ledger task continues from its checkpoint (http.py); a stopped job or run does not (jobs.py resume). */
export const canContinue = (t: Task): boolean => t.job_id == null && t.target === 'character' && t.task_id != null;

const ENDED = new Set<Task['status']>(['succeeded', 'accepted', 'rejected', 'failed', 'denied', 'expired', 'cancelled']);

/** Why a job cancel answered cancelled:false: jobs.py settles only a queued, running, interrupted or waiting_user job. */
export const notStopped = (t: Task): string =>
  i18next.t(`features:task.stop.notStopped.${t.status === 'needs_review' ? 'needsReview' : ENDED.has(t.status) ? 'ended' : 'changed'}`);

/** 停止任务确认：全站一个动词、一个确认框；默认焦点在「不停止」；写明产物保留，以及之后能不能「继续」。 */
export interface StopConfirmProps {
  /** 是否打开 */
  open: boolean;
  /** 要停的任务标题 */
  target: string;
  /** 停止后能否「继续」（canContinue）；默认不能 */
  resume?: boolean;
  /** 停止 */
  onConfirm: () => void;
  /** 不停止 / esc */
  onCancel: () => void;
}

export function StopConfirm({ open, target, resume, onConfirm, onCancel }: StopConfirmProps) {
  const { t } = useTranslation('features');
  return (
    <div data-stub="StopConfirm" hidden={!open}>
      {open && (
        <Confirm
          danger
          tail="stop"
          kbd="esc"
          title={t('task.stop.titleOne', { title: target })}
          note={t('task.stop.body', { after: t(resume ? 'task.stop.after.all' : 'task.stop.after.none') })}
          cancelLabel={t('task.stop.keep')}
          confirmLabel={t('task.stop.action')}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      )}
    </div>
  );
}
