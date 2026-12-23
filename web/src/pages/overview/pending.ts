import type { PendingItem } from '../../domain';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

export const KIND_LABEL: Record<PendingItem['kind'], string> = labelTable(['approval', 'question', 'review'] as const, (k) => i18next.t(`overview:pending.kind.${k}`));

export const requestKey = (item: PendingItem) => `${item.kind}:${item.id}:${item.generation}`;

/** Seconds left at `now`, counted down from the snapshot time; null = no deadline. */
export function leftAt(item: PendingItem, now: number, at: number): number | null {
  if (item.kind === 'review' || item.seconds_left == null) return null;
  return Math.max(0, item.seconds_left - Math.floor((now - at) / 1000));
}

export function isExpired(item: PendingItem, now: number, at: number): boolean {
  return item.kind === 'approval' && leftAt(item, now, at) === 0;
}
