import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import type { MenuItem } from '../../ui';
import type { ChatCharacter } from './useChatData';

/** The right-click menu of a character's tab. `working`: agentd refuses a new topic for the character on the desktop meanwhile. */
export function tabMenu(c: ChatCharacter, present: string | null, working: boolean, onNew: () => void, onSwap: () => void): MenuItem[] {
  return [
    { kind: 'item', label: i18next.t('chat:topics.new'), disabled: c.id === present && working, reason: i18next.t('chat:topics.busyNew'), onSelect: onNew },
    { kind: 'item', label: i18next.t('chat:tabMenu.switch', { name: c.name }), disabled: c.id === present, reason: i18next.t('chat:tabMenu.onDesk', { name: c.name }), onSelect: onSwap },
    { kind: 'item', label: i18next.t('chat:tabMenu.memory', { name: c.name }), onSelect: () => navigate({ page: 'memory', view: 'about', owner: c.id }) },
  ];
}
