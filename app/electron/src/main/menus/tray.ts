import { i18n } from '../../common/i18n.ts';
import { MENU_ROUTES, type MenuState } from '../../common/menus.ts';
import { traits } from '../platform/index.ts';
import { item, type MenuItem, type MenuPorts, page, SEPARATOR, submenu } from './items.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export type TrayPorts = MenuPorts & { checkUpdates?(): void };

function trayMenu(s: MenuState, ports: TrayPorts): MenuItem[] {
  const home = item('home', i18n.t('menus:tray.home'), page(ports, MENU_ROUTES.home), { accelerator: 'Command+0' });
  const diag = item('diag', i18n.t('menus:tray.diag'), page(ports, MENU_ROUTES.diag));
  const quitItem = item('quit', i18n.t('menus:tray.quit'), () => ports.quit(), { accelerator: 'Command+Q' });
  if (s.configError !== null) {
    return [
      { id: 'configError', label: i18n.t('menus:tray.configError', { error: s.configError }), enabled: false }, SEPARATOR, home, SEPARATOR, diag,
      // No child was started without a config, so there is nothing to restart.
      item('restartChildren', i18n.t('menus:tray.restartChildren'), undefined), quitItem,
    ];
  }
  const unread = s.recent.filter((a) => a.unread).length, open = ports.openAnnouncement, pick = ports.switchCharacter;
  // A check would read as selected: the unread ones lead with a dot.
  const recent: MenuItem[] = [
    ...s.recent.map((a): MenuItem => ({ ...item(`announcement.${a.id}`, a.unread ? `● ${a.text}` : a.text, open && (() => open(a.id))),
      sublabel: a.time })),
    SEPARATOR, item('markAllRead', i18n.t('menus:tray.markAllRead'), ports.markAllAnnouncementsRead, { enabled: unread > 0 }),
    item('allRecent', i18n.t('menus:tray.allRecent'), page(ports, MENU_ROUTES.inbox)),
  ];
  const setHidden = ports.setHidden;
  const e: MenuItem[] = [
    home, item('conversation', i18n.t('menus:tray.conversation'), page(ports, MENU_ROUTES.conversation), { accelerator: 'Command+2' }),
    // Hidden, she has no renderer to connect.
    item('visibility', i18n.t(s.avatarHidden ? 'menus:tray.show' : 'menus:tray.hide'), setHidden && (() => setHidden(!s.avatarHidden)),
      { enabled: s.avatarHidden || s.avatarConnected }), SEPARATOR,
    submenu('recent', i18n.t('menus:tray.recent'), recent), SEPARATOR,
  ];
  e.push(item('resetPosition', i18n.t('menus:tray.resetPosition'), ports.resetPosition), item('resetPanels', i18n.t('menus:tray.resetPanels'), ports.resetPanels), SEPARATOR,
    submenu('characters', i18n.t('menus:tray.characters'), [
      ...s.characters.map((c) => item(`character.${c.id}`, c.name, pick && (() => pick(c.id)),
        { checked: c.id === s.currentCharacter, enabled: !s.characterSwitching })),
      SEPARATOR, item('characterCard', i18n.t('menus:items.characterPage'), page(ports, MENU_ROUTES.character)),
    ], !s.characterSwitching));
  e.push(SEPARATOR, item('settings', i18n.t('menus:tray.settings'), page(ports, MENU_ROUTES.settings), { accelerator: 'Command+,' }),
    item('checkUpdates', i18n.t('menus:tray.checkUpdates'), ports.checkUpdates),
    ...(s.devMode ? [diag, item('turns', i18n.t('menus:tray.turns'), page(ports, MENU_ROUTES.turns))] : []),
    item('restartChildren', i18n.t('menus:tray.restartChildren'), ports.restartChildren), quitItem);
  return e;
}

export function trayContextMenu(platform: ShellPlatform, s: MenuState, ports: TrayPorts): MenuItem[] {
  if (traits(platform).menuBarKeys) return trayMenu(s, ports);
  return trayMenu(s, ports).map((i) => {
    const { accelerator, ...rest } = i;
    return accelerator?.startsWith('Command+') ? rest : i;
  });
}
