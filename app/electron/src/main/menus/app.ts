import type { Input } from 'electron';
import { accelerator, hotkeysPaused } from '../../common/desktop-hotkey.ts';
import { i18n } from '../../common/i18n.ts';
import { isOverlay, traits } from '../platform/index.ts';
import { item, type MenuItem, type MenuPorts, SEPARATOR } from './items.ts';
import type { TrayPorts } from './tray.ts';
import { pressName } from '../../../../../protocol/ui-bridge/hotkey.mts';
import { KEYED_PAGES } from '../../../../../protocol/ui-bridge/pages.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** common/settings.ts `windowHotkeys`. */
export type Keys = Readonly<Record<string, string>>;

/** A menu item's key on the Mac, as saved. */
export const held = (keys: Keys, id: string) => {
  const at = accelerator(keys[id]!, 'mac', 'window');
  return at === null ? {} : { accelerator: at };
};

export function appMenu(ports: Pick<MenuPorts, 'openMain' | 'quit'> & Pick<TrayPorts, 'checkUpdates'>, keys: Keys): MenuItem[] {
  const items = KEYED_PAGES.map((id): MenuItem =>
    ({ id: id === 'settings' ? id : `go.${id}`, label: i18n.t(`menus:app.${id}`), ...held(keys, `hk_page_${id}`), click: () => ports.openMain(`/${id}`) }));
  return [
    { label: 'Agentic Complex', submenu: [...items.filter((i) => i.id === 'settings'), item('checkUpdates', i18n.t('menus:app.checkUpdates'), ports.checkUpdates), SEPARATOR,
      { id: 'quit', label: i18n.t('menus:app.quit'), accelerator: 'Command+Q', click: () => ports.quit() }] },
    // `role: 'close'` would close a desktop panel that has the keyboard for good.
    { label: i18n.t('menus:app.file'), submenu: [{ id: 'close', label: i18n.t('common:actions.closeWindow'), ...held(keys, 'hk_close'), click: (_item, win) => {
      if (win && !isOverlay(win)) win.close();
    } }] },
    { label: i18n.t('menus:app.edit'), submenu: [
      { id: 'undo', label: i18n.t('menus:app.undo'), role: 'undo', accelerator: 'Command+Z' },
      { id: 'redo', label: i18n.t('menus:app.redo'), role: 'redo', accelerator: 'Shift+Command+Z' }, SEPARATOR,
      { id: 'cut', label: i18n.t('menus:app.cut'), role: 'cut', accelerator: 'Command+X' },
      { id: 'copy', label: i18n.t('menus:app.copy'), role: 'copy', accelerator: 'Command+C' },
      { id: 'paste', label: i18n.t('menus:app.paste'), role: 'paste', accelerator: 'Command+V' },
      { id: 'selectAll', label: i18n.t('menus:app.selectAll'), role: 'selectAll', accelerator: 'Command+A' }] },
    { label: i18n.t('menus:app.go'), submenu: items.filter((i) => i.id !== 'settings') },
    { label: i18n.t('menus:app.window'), submenu: [{ id: 'minimize', label: i18n.t('menus:app.minimize'), role: 'minimize', accelerator: 'Command+M' }] },
  ];
}

type KeyInput = Pick<Input, 'type' | 'key' | 'code' | 'control' | 'alt' | 'shift' | 'meta'>;

/** Windows shows no menu bar, so the main window asks this for the menu's keys: the id in `keys` of the one pressed. */
function pressed(platform: ShellPlatform, input: KeyInput, keys: () => Keys): string | null {
  if (hotkeysPaused || traits(platform).menuBarKeys || input.type !== 'keyDown') return null;
  const name = pressName(input);
  return Object.entries(keys()).find(([, key]) => key !== '' && key === name)?.[0] ?? null;
}

export function pageShortcut(platform: ShellPlatform, input: KeyInput, keys: () => Keys): string | null {
  const id = pressed(platform, input, keys);
  return id?.startsWith('hk_page_') ? `/${id.slice('hk_page_'.length)}` : null;
}

export const closeShortcut = (platform: ShellPlatform, input: KeyInput, keys: () => Keys): boolean => pressed(platform, input, keys) === 'hk_close';
