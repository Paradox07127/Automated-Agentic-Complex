import i18next from '../../i18n';
import { labelTable } from '../labelTable';
import type { TaskAction } from './TaskDetail';

/** Delivery decision failure codes and their copy (deliveries.py:240-283, http.py:42-43,64). */
const DECIDE_FAIL_CODES = [
  'task_not_reviewable',
  'delivery_superseded',
  'delivery_already_decided',
  'delivery_scope_revoked',
  'invalid_delivery_revision',
  'delivery_version_changed',
  'delivery_revoked',
  'unknown_delivery',
  'unknown_task',
  'invalid_canonical_task',
  'invalid_delivery_payload',
] as const;
export type DecideFailCode = (typeof DECIDE_FAIL_CODES)[number];

const DECIDE_NEXT: Partial<Record<DecideFailCode, { next: 'seeLatest' | 'viewLatest' | 'permSettings'; action: TaskAction }>> = {
  delivery_superseded: { next: 'seeLatest', action: { kind: 'open_latest' } },
  delivery_scope_revoked: { next: 'permSettings', action: { kind: 'open_settings', group: 'perm', item: 'scope' } },
  invalid_delivery_revision: { next: 'viewLatest', action: { kind: 'open_latest' } },
  delivery_version_changed: { next: 'viewLatest', action: { kind: 'open_latest' } },
};

export const DECIDE_FAIL: Record<DecideFailCode, { text: string; next?: string; action?: TaskAction }> = labelTable(DECIDE_FAIL_CODES, (code) => {
  const then = DECIDE_NEXT[code];
  const text = i18next.t(`features:task.decideFail.${code}`);
  return then ? { text, next: i18next.t(`features:task.decideNext.${then.next}`), action: then.action } : { text };
});
