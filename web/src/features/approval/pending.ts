import { useMemo } from 'react';
import { appNow } from '../../bridge/clock';
import type { Approval, PendingItem } from '../../domain';
import { labelTable } from '../labelTable';
import i18next from '../../i18n';
import { useCountdown } from '../../ui/useCountdown';

export const KIND_LABEL: Record<PendingItem['kind'], string> = labelTable(['approval', 'question'] as const, (k) => i18next.t(`overview:pending.kind.${k}`));

export const requestKey = (item: PendingItem) => `${item.kind}:${item.id}:${item.generation}`;

/** `at`: when the snapshot that gave its seconds left was read. */
export function isExpired(item: PendingItem, now: number, at: number): boolean {
  return item.kind === 'approval' && item.seconds_left != null && item.seconds_left <= Math.floor((now - at) / 1000);
}

/** When agentd stops waiting for the answer (epoch ms); null when it waits until answered. */
export const answerBy = (a: Approval) => (a.seconds_left == null ? null : a.fetched_at + a.seconds_left * 1000);

/** Seconds left until `at`, counting down. The read that gave it may be long before the card shows. */
export const useLeftUntil = (at: number | null) => useCountdown(useMemo(() => (at === null ? null : Math.max(0, (at - appNow()) / 1000)), [at]));
