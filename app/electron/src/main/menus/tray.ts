import { i18n } from '../../common/i18n.ts';
import { MENU_ROUTES, type MenuState } from '../../common/menus.ts';
import { traits } from '../platform/index.ts';
import { item, type MenuItem, type MenuPorts, page, SEPARATOR } from './items.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export type TrayPorts = MenuPorts & { checkUpdates?(): void };

function trayMenu(s: MenuState, ports: TrayPorts): MenuItem[] {
  const home = item('home', i18n.t('menus:tray.home'), page(ports, MENU_ROUTES.home), { accelerator: 'Command+0' });
  const diag = item('diag', i18n.t('menus:tray.diag'), page(ports, MENU_ROUTES.diag));
  const quitItem = item('quit', i18n.t('menus:tray.quit'), () => ports.quit(), { accelerator: 'Command+Q' });
  if (s.configError !== null) {
    return [
      { id: 'configError', label: i18n.t('menus:tray.configError', { error: s.configError }), enabled: false }, SEPARATOR, home, SEPARATOR, diag,
      SEPARATOR, quitItem,
    ];
  }
  const setHidden = ports.setHidden;
  return [
    home,
    item('visibility', i18n.t(s.avatarHidden ? 'menus:tray.show' : 'menus:tray.hide'), setHidden && (() => setHidden(!s.avatarHidden)),
      { enabled: s.avatarHidden || s.avatarConnected }),
    SEPARATOR,
    item('resetPosition', i18n.t('menus:tray.resetPosition'), ports.resetPosition),
    item('resetPanels', i18n.t('menus:tray.resetPanels'), ports.resetPanels),
    item('restartChildren', i18n.t('menus:tray.restartChildren'), ports.restartChildren),
    SEPARATOR,
    item('settings', i18n.t('menus:tray.settings'), page(ports, MENU_ROUTES.settings), { accelerator: 'Command+,' }),
    item('checkUpdates', i18n.t('menus:tray.checkUpdates'), ports.checkUpdates),
    ...(s.devMode ? [diag, item('turns', i18n.t('menus:tray.turns'), page(ports, MENU_ROUTES.turns))] : []),
    SEPARATOR,
    quitItem,
  ];
}

export function trayContextMenu(platform: ShellPlatform, s: MenuState, ports: TrayPorts): MenuItem[] {
  if (traits(platform).menuBarKeys) return trayMenu(s, ports);
  return trayMenu(s, ports).map((i) => {
    const { accelerator, ...rest } = i;
    return accelerator?.startsWith('Command+') ? rest : i;
  });
}
