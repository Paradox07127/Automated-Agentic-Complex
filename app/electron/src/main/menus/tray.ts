// The menu bar icon's menu, built afresh each time it opens.
import type { ShellPlatform } from '../../common/config.ts';
import { i18n } from '../../common/i18n.ts';
import { MENU_ROUTES, type MenuState } from '../../common/menus.ts';
import { menuBarKeys } from '../platform/index.ts';
import { appearanceItem, characterEntries, framingItems, freeRoamItem, item, label, type MenuItem, type MenuPorts, page, quietItem, SEPARATOR,
  submenu } from './items.ts';

/** `checkUpdates`: 检查更新; absent in a dev run, which greys it. */
export type TrayPorts = MenuPorts & { checkUpdates?(): void };

export function trayMenu(s: MenuState, ports: TrayPorts): MenuItem[] {
  const quit = () => ports.quit();
  const home = item('home', i18n.t('menus:tray.home'), page(ports, MENU_ROUTES.home), { accelerator: 'Command+0' });
  const diag = item('diag', i18n.t('menus:tray.diag'), page(ports, MENU_ROUTES.diag));
  const quitItem = item('quit', i18n.t('menus:tray.quit'), quit, { accelerator: 'Command+Q' });
  if (s.configError !== null) {
    return [
      label('configError', i18n.t('menus:tray.configError', { error: s.configError })), SEPARATOR, home, SEPARATOR, diag,
      item('restartChildren', i18n.t('menus:tray.restartChildren'), ports.restartChildren), quitItem,
    ];
  }
  const unread = s.recent.filter((a) => a.unread).length, open = ports.openAnnouncement;
  // A check would read as selected: the unread ones lead with a dot.
  const recent: MenuItem[] = [
    ...s.recent.map((a): MenuItem => ({ ...item(`announcement.${a.id}`, a.unread ? `● ${a.text}` : a.text, open && (() => open(a.id))),
      sublabel: a.time })),
    SEPARATOR, item('markAllRead', i18n.t('menus:tray.markAllRead'), ports.markAllAnnouncementsRead, { enabled: unread > 0 }),
  ];
  const e: MenuItem[] = [
    home, item('conversation', i18n.t('menus:tray.conversation'), page(ports, MENU_ROUTES.conversation), { accelerator: 'Command+2' }), SEPARATOR,
    submenu('recent', i18n.t('menus:tray.recent'), recent), SEPARATOR,
    quietItem(s, ports),
  ];
  e.push(...framingItems(s, ports));
  const freeRoam = freeRoamItem(s, ports);
  if (freeRoam) e.push(freeRoam);
  e.push(item('resetPosition', i18n.t('menus:tray.resetPosition'), ports.resetPosition), item('resetPanels', i18n.t('menus:tray.resetPanels'), ports.resetPanels), SEPARATOR,
    submenu('characters', i18n.t('menus:tray.characters'), characterEntries(s, ports), { enabled: !s.characterSwitching }));
  const looks = appearanceItem(s, ports);
  if (looks) e.push(looks);
  e.push(SEPARATOR, item('settings', i18n.t('menus:tray.settings'), page(ports, MENU_ROUTES.settings), { accelerator: 'Command+,' }),
    item('checkUpdates', i18n.t('menus:tray.checkUpdates'), ports.checkUpdates), diag, item('turns', i18n.t('menus:tray.turns'), page(ports, MENU_ROUTES.turns)),
    item('restartChildren', i18n.t('menus:tray.restartChildren'), ports.restartChildren), quitItem);
  return e;
}

/** The menu `trayClick` pops up: `trayMenu`, off the Mac without its Command+ shortcuts. */
export function trayContextMenu(platform: ShellPlatform, s: MenuState, ports: TrayPorts): MenuItem[] {
  if (menuBarKeys(platform)) return trayMenu(s, ports);
  return trayMenu(s, ports).map((i) => {
    const { accelerator, ...rest } = i;
    return accelerator?.startsWith('Command+') ? rest : i;
  });
}
