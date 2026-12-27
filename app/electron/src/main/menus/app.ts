import type { Input } from 'electron';
import { hotkeysPaused } from '../../common/desktop-hotkey.ts';
import { i18n } from '../../common/i18n.ts';
import { isOverlay, traits } from '../platform/index.ts';
import { item, type MenuItem, type MenuPorts, SEPARATOR } from './items.ts';
import type { TrayPorts } from './tray.ts';
import { KEYED_PAGES, PAGES } from '../../../../../protocol/ui-bridge/pages.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

const pageKey = (id: (typeof KEYED_PAGES)[number]) => PAGES[id].hotkey.slice(1);

export function appMenu(ports: Pick<MenuPorts, 'openMain' | 'quit'> & Pick<TrayPorts, 'checkUpdates'>): MenuItem[] {
  const items = KEYED_PAGES.map((id): MenuItem =>
    ({ id: id === 'settings' ? id : `go.${id}`, label: i18n.t(`menus:app.${id}`), accelerator: `Command+${pageKey(id)}`, click: () => ports.openMain(`/${id}`) }));
  return [
    { label: 'Agentic Complex', submenu: [...items.filter((i) => i.id === 'settings'), item('checkUpdates', i18n.t('menus:app.checkUpdates'), ports.checkUpdates), SEPARATOR,
      { id: 'quit', label: i18n.t('menus:app.quit'), accelerator: 'Command+Q', click: () => ports.quit() }] },
    // `role: 'close'` would close a desktop panel that has the keyboard for good.
    { label: i18n.t('menus:app.file'), submenu: [{ id: 'close', label: i18n.t('common:actions.closeWindow'), accelerator: 'Command+W', click: (_item, win) => {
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

type KeyInput = Pick<Input, 'type' | 'key' | 'control' | 'alt' | 'shift' | 'meta'>;

function ctrlKey(platform: ShellPlatform, input: KeyInput): string | null {
  if (hotkeysPaused || traits(platform).menuBarKeys || input.type !== 'keyDown' || !input.control || input.alt || input.shift || input.meta) return null;
  return input.key;
}

/** Windows shows no menu bar, so the main window asks this for the menu's keys with Ctrl. */
export function pageShortcut(platform: ShellPlatform, input: KeyInput): string | null {
  const pressed = ctrlKey(platform, input), id = KEYED_PAGES.find((p) => pageKey(p) === pressed);
  return id ? `/${id}` : null;
}

export function closeShortcut(platform: ShellPlatform, input: KeyInput): boolean {
  return ctrlKey(platform, input)?.toLowerCase() === 'w';
}
