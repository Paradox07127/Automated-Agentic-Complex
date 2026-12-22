import { useTranslation } from 'react-i18next';
import type { Task } from '../../domain';
import i18next from '../../i18n';
import { Btn, Dialog } from '../../ui';

/** A stopped character ledger task continues from its checkpoint (http.py); a stopped job or run does not (jobs.py resume). */
export const canContinue = (t: Task): boolean => t.job_id == null && t.target === 'character' && t.task_id != null;

type StopResume = 'all' | 'none' | 'some';

/** Whether the tasks being stopped can 继续 afterwards. */
export function resumeOf(tasks: readonly Task[]): StopResume {
  const n = tasks.filter(canContinue).length;
  return n === 0 ? 'none' : n === tasks.length ? 'all' : 'some';
}

const ENDED = new Set<Task['status']>(['succeeded', 'accepted', 'rejected', 'failed', 'denied', 'expired', 'cancelled']);

/** Why a job cancel answered cancelled:false: jobs.py settles only a queued, running, interrupted or waiting_user job. */
export function notStopped(t: Task): string {
  if (t.status === 'needs_review') return i18next.t('features:task.stop.notStopped.needsReview');
  if (ENDED.has(t.status)) return i18next.t('features:task.stop.notStopped.ended');
  return i18next.t('features:task.stop.notStopped.changed');
}

/** 停止任务确认：全站一个动词、一个确认框；默认焦点在「不停止」；写明产物保留，以及之后能不能「继续」。 */
export interface StopConfirmProps {
  /** 是否打开 */
  open: boolean;
  /** 要停的任务标题；多选时传数量 */
  target: string | number;
  /** 停止后能否「继续」（resumeOf）；默认不能 */
  resume?: StopResume;
  /** 停止 */
  onConfirm?: () => void;
  /** 不停止 / esc */
  onCancel?: () => void;
}

export function StopConfirm({ open, target, resume = 'none', onConfirm, onCancel }: StopConfirmProps) {
  const { t } = useTranslation('features');
  const title = typeof target === 'number' ? t('task.stop.titleMany', { count: target }) : t('task.stop.titleOne', { title: target });
  return (
    <div data-stub="StopConfirm" hidden={!open}>
      <Dialog
        open={open}
        danger
        title={title}
        onClose={onCancel}
        footer={
          <>
            <Btn variant="secondary" tail="close" kbd="esc" onClick={onCancel}>
              {t('task.stop.keep')}
            </Btn>
            <Btn variant="danger" tail="stop" onClick={onConfirm}>
              {t('task.stop.action')}
            </Btn>
          </>
        }
      >
        <p>{t('task.stop.body', { after: t(`task.stop.after.${resume}`) })}</p>
      </Dialog>
    </div>
  );
}
