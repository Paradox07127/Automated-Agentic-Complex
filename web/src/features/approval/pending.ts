import type { PendingItem } from '../../domain';
import { labelTable } from '../labelTable';
import i18next from '../../i18n';

export const KIND_LABEL: Record<PendingItem['kind'], string> = labelTable(['approval', 'question', 'review'] as const, (k) => i18next.t(`overview:pending.kind.${k}`));

export const requestKey = (item: PendingItem) => `${item.kind}:${item.id}:${item.generation}`;

/** `at`: when the snapshot that gave its seconds left was read. */
export function isExpired(item: PendingItem, now: number, at: number): boolean {
  return item.kind === 'approval' && item.seconds_left != null && item.seconds_left <= Math.floor((now - at) / 1000);
}
