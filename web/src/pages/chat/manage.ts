import type { Conversation } from '../../domain';
import i18next from '../../i18n';
import type { MenuItem } from '../../ui';

export interface ManageActions {
  restore: () => void;
  pin: () => void;
  archive: () => void;
  rename: () => void;
  remove: () => void;
}

/** A topic row's right-click menu; deleting, or archiving the active one, waits for the role. */
export function manageItems(c: Conversation, busy: boolean, a: ManageActions): MenuItem[] {
  const del = (hint?: string): MenuItem => ({ kind: 'item', label: i18next.t('chat:manage.delete'), ...(hint ? { hint } : {}), danger: true, disabled: busy, reason: i18next.t('chat:manage.busyDelete'), onSelect: a.remove });
  return c.archived
    ? [{ kind: 'item', label: i18next.t('chat:manage.restore'), onSelect: a.restore }, { kind: 'sep' }, del()]
    : [
        { kind: 'item', label: c.pinned ? i18next.t('chat:manage.unpin') : i18next.t('chat:manage.pin'), onSelect: a.pin },
        { kind: 'item', label: i18next.t('chat:manage.rename'), hint: 'F2', onSelect: a.rename },
        { kind: 'item', label: i18next.t('chat:manage.archive'), disabled: busy && c.active, reason: i18next.t('chat:manage.busyArchive'), onSelect: a.archive },
        { kind: 'sep' },
        del('⌫'),
      ];
}
