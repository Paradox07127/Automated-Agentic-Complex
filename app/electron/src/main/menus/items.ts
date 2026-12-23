import type { MenuItemConstructorOptions } from 'electron';
import { idsOfKeys } from '../../common/settings.ts';
import { PushSource } from '../../common/push.ts';

export type MenuItem = MenuItemConstructorOptions;

export interface MenuPorts {
  openMain(route: string): void;
  quit(): void;
  openAnnouncement?(id: string): void;
  markAllAnnouncementsRead?(): void;
  setHidden?(hidden: boolean): void;
  resetPosition?(): void;
  switchCharacter?(id: string): void;
  restartChildren?(): void;
  resetPanels?(): void;
}

export const SEPARATOR: MenuItem = { type: 'separator' };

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

export function submenu(id: string, label: string, submenu: MenuItem[], enabled = true): MenuItem {
  return { id, label, enabled, submenu };
}

export const page = (ports: MenuPorts, route: string) => () => ports.openMain(route);

export class SettingsChanges extends PushSource {
  constructor() {
    super('change', { replay: false });
  }

  changed(keys: string[]): void {
    const ids = idsOfKeys(keys);
    if (ids.length > 0) this.send({ ids });
  }
}
