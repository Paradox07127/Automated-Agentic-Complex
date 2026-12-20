// The app's main menu: an accessory app never shows it, but its key equivalents work
// while a window of the app is key. ⌘0–⌘6 and ⌘, open pages; the close, minimize and edit items act on the focused window.
import type { Input } from 'electron';
import { i18n } from '../../common/i18n.ts';
import type { Plugins } from '../../common/plugins.ts';
import { PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import { isOverlay, menuBarKeys } from '../platform/index.ts';
import { item, type MenuItem, type MenuPorts, SEPARATOR } from './items.ts';
import type { TrayPorts } from './tray.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** 设置 and 前往's pages by each page's route.ts `hotkey` (角色's ⌘4 is the menu's own): id, its `menus:app` label, the key after
 *  Command+, route. */
const PAGES = [['settings', 'settings', ',', '/settings'], ['go.home', 'home', '0', '/home'], ['go.overview', 'overview', '1', '/overview'],
  ['go.chat', 'chat', '2', '/chat'], ['go.memory', 'memory', '3', '/memory'], ['go.character', 'character', '4', '/character'],
  ['go.tasks', 'tasks', '5', '/tasks'], ['go.features', 'features', '6', '/features']] as const;

/** PAGES without those whose plug-ins are all off in `plugins`. */
function pages(plugins: Plugins) {
  const on = new Set<string>(PLUGINS.filter((p) => plugins[p.id]).flatMap((p) => p.web.pages));
  const off = new Set<string>(PLUGINS.flatMap((p) => p.web.pages).filter((page) => !on.has(page)));
  return PAGES.filter(([id]) => !off.has(id.slice('go.'.length)));
}

/** `plugins` are the ones agentd runs with: 前往 leaves out the pages of those that are off. */
export function appMenu(ports: Pick<MenuPorts, 'openMain' | 'quit'> & Pick<TrayPorts, 'checkUpdates'>, plugins: Plugins): MenuItem[] {
  const [settings, ...go] = pages(plugins).map(([id, label, key, route]): MenuItem =>
    ({ id, label: i18n.t(`menus:app.${label}`), accelerator: `Command+${key}`, click: () => ports.openMain(route) }));
  return [
    { label: 'Agentic Complex', submenu: [settings!, item('checkUpdates', i18n.t('menus:app.checkUpdates'), ports.checkUpdates), SEPARATOR,
      { id: 'quit', label: i18n.t('menus:app.quit'), accelerator: 'Command+Q', click: () => ports.quit() }] },
    // `role: 'close'` would close a desktop panel that has the keyboard for good.
    { label: i18n.t('menus:app.file'), submenu: [{ id: 'close', label: i18n.t('menus:app.close'), accelerator: 'Command+W', click: (_item, win) => {
      if (win && !isOverlay(win)) win.close();
    } }] },
    { label: i18n.t('menus:app.edit'), submenu: [
      { id: 'undo', label: i18n.t('menus:app.undo'), role: 'undo', accelerator: 'Command+Z' },
      { id: 'redo', label: i18n.t('menus:app.redo'), role: 'redo', accelerator: 'Shift+Command+Z' }, SEPARATOR,
      { id: 'cut', label: i18n.t('menus:app.cut'), role: 'cut', accelerator: 'Command+X' },
      { id: 'copy', label: i18n.t('menus:app.copy'), role: 'copy', accelerator: 'Command+C' },
      { id: 'paste', label: i18n.t('menus:app.paste'), role: 'paste', accelerator: 'Command+V' },
      { id: 'selectAll', label: i18n.t('menus:app.selectAll'), role: 'selectAll', accelerator: 'Command+A' }] },
    { label: i18n.t('menus:app.go'), submenu: go },
    { label: i18n.t('menus:app.window'), submenu: [{ id: 'minimize', label: i18n.t('menus:app.minimize'), role: 'minimize', accelerator: 'Command+M' }] },
  ];
}

type KeyInput = Pick<Input, 'type' | 'key' | 'control' | 'alt' | 'shift' | 'meta'>;

/** The key `input` presses with Ctrl alone on Windows; null for any other press and on the Mac, whose menu has its keys. */
function ctrlKey(platform: ShellPlatform, input: KeyInput): string | null {
  if (menuBarKeys(platform) || input.type !== 'keyDown' || !input.control || input.alt || input.shift || input.meta) return null;
  return input.key;
}

/**
 * Windows shows no menu bar, so the main window's `before-input-event` asks this: the route of the `appMenu` page whose
 * Command+ key `input` presses with Ctrl alone (Ctrl+0–4, Ctrl+,), gated by `plugins` alike; null for any other key and on
 * the Mac, whose menu has them.
 */
export function pageShortcut(platform: ShellPlatform, input: KeyInput, plugins: Plugins): string | null {
  const pressed = ctrlKey(platform, input);
  return pages(plugins).find(([, , key]) => key === pressed)?.[3] ?? null;
}

/** Whether `input` is Windows's Ctrl+W, which closes the main window as `appMenu`'s 关闭窗口 (Command+W) does. */
export function closeShortcut(platform: ShellPlatform, input: KeyInput): boolean {
  return ctrlKey(platform, input)?.toLowerCase() === 'w';
}
