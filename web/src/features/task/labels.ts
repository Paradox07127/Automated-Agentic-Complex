// Text for task source and status, shared by the task list, detail and drawer.
import { formatClock, pendingKind, stateVisual, type EffectiveState, type PendingItem, type Task, type VisualStateKey } from '../../domain';
import i18next from '../../i18n';

export function sourceLabel(task: Pick<Task, 'source' | 'agent'>): string {
  if (task.source === 'role') return i18next.t('features:task.source.role');
  return `${task.agent ?? ''} │ ${i18next.t(task.source === 'code' ? 'features:task.source.code' : 'features:task.source.ext')}`;
}

/** State key for the status lamp (StatusTag while waiting): stopped and queued get their own glyphs, everything else follows effectiveState. */
export function statusKey(task: Pick<Task, 'status'>, effective: EffectiveState, stoppedAt: number | null = null): VisualStateKey {
  if (stoppedAt != null || task.status === 'cancelled' || task.status === 'interrupted') return task.status === 'interrupted' ? 'interrupted' : 'stopped';
  if (task.status === 'queued' && effective === 'running') return 'queued';
  return effective;
}

/** Status label: waiting says what it waits for ("◆ 等你批准 · 2 张"); stopped carries its time. */
export function statusLabel(task: Pick<Task, 'status'>, effective: EffectiveState, pending: readonly PendingItem[], stoppedAt: number | null = null): string {
  const key = statusKey(task, effective, stoppedAt);
  if (key === 'stopped') return stoppedAt != null ? i18next.t('features:task.status.canceledAt', { time: formatClock(stoppedAt) }) : stateVisual('cancelled').label;
  if (effective === 'waiting') {
    const open = pending.filter((p) => !p.resolved);
    const approvals = open.filter((p) => pendingKind(p) === 'approval').length;
    if (approvals > 0) return i18next.t('features:task.status.awaitingApprovals', { count: approvals });
    if (task.status === 'needs_review' || open.some((p) => p.kind === 'review')) return i18next.t('features:task.status.awaitingReview');
    if (open.some((p) => p.kind === 'question')) return i18next.t('common:status.awaitingAnswer');
    return stateVisual('awaiting_approval').label;
  }
  return stateVisual(key).label;
}
