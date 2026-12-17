// The commands every menu item calls and the items the tray menu and the character menu share. An action whose port is not given is greyed.
import type { MenuItemConstructorOptions } from 'electron';
import { i18n } from '../../common/i18n.ts';
import { idsOfKeys } from '../../common/settings.ts';
import { MENU_ROUTES, type MenuState } from '../../common/menus.ts';
import { PushSource } from '../../common/push.ts';

export type MenuItem = MenuItemConstructorOptions;

export interface MenuPorts {
  /** A main window hash route (`MENU_ROUTES`), the window brought up. */
  openMain(route: string): void;
  quit(): void;
  /** companion.log. */
  log(line: string): void;
  /** 最近消息: marks one read and selects its session when it has one. */
  openAnnouncement?(id: string): void;
  markAllAnnouncementsRead?(): void;
  /** `PUT /observation/quiet`: `until` in epoch seconds, null to end it. */
  setQuiet?(until: number | null): Promise<void>;
  resetPosition?(): void;
  switchCharacter?(id: string): void;
  restartChildren?(): void;
  /** 复位浮窗: the desktop panels back to their default offsets. */
  resetPanels?(): void;
  /** Epoch milliseconds; tests drive it. */
  now?(): number;
}

export const SEPARATOR: MenuItem = { type: 'separator' };

/** An item that runs `run`; without it (no port) the item is greyed. `checked` makes it a check item. */
export function item(id: string, label: string, run: (() => void) | undefined,
  o: { accelerator?: string; checked?: boolean; enabled?: boolean } = {}): MenuItem {
  const out: MenuItem = { id, label, enabled: (o.enabled ?? true) && run !== undefined };
  if (o.checked !== undefined) {
    out.type = 'checkbox';
    out.checked = o.checked;
  }
  if (o.accelerator !== undefined) out.accelerator = o.accelerator;
  if (run) out.click = () => run();
  return out;
}

export function submenu(id: string, label: string, entries: MenuItem[], o: { checked?: boolean; enabled?: boolean } = {}): MenuItem {
  const out: MenuItem = { id, label, enabled: o.enabled ?? true, submenu: entries };
  if (o.checked !== undefined) out.checked = o.checked;
  return out;
}

/** A row that only shows text. */
export function label(id: string, text: string): MenuItem {
  return { id, label: text, enabled: false };
}

export const page = (ports: MenuPorts, route: string) => () => ports.openMain(route);

/** The character list and 打开角色页…, under 切换角色. */
export function characterEntries(s: MenuState, ports: MenuPorts): MenuItem[] {
  const pick = ports.switchCharacter;
  return [
    ...s.characters.map((c) => item(`character.${c.id}`, c.name, pick && (() => pick(c.id)),
      { checked: c.id === s.currentCharacter, enabled: !s.characterSwitching })),
    SEPARATOR, item('characterCard', i18n.t('menus:items.characterPage'), page(ports, MENU_ROUTES.character)),
  ];
}

/** The settings change source: event `change` with the settings page's ids of the keys that have one. */
export class SettingsChanges extends PushSource {
  constructor() {
    super('change', { replay: false });
  }

  changed(keys: string[]): void {
    const ids = idsOfKeys(keys);
    if (ids.length > 0) this.send({ ids });
  }
}
