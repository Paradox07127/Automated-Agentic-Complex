import type { MenuItemConstructorOptions } from 'electron';
import { idsOfKeys } from '../../common/settings.ts';
import { PushSource } from '../../common/push.ts';

export type MenuItem = MenuItemConstructorOptions;

export interface MenuPorts {
  openMain(route: string): void;
  quit(): void;
  setHidden?(hidden: boolean): void;
  resetPosition?(): void;
  restartChildren?(): void;
  resetPanels?(): void;
}

export const SEPARATOR: MenuItem = { type: 'separator' };

export function item(id: string, label: string, run: (() => void) | undefined,
  o: { accelerator?: string; enabled?: boolean } = {}): MenuItem {
  const out: MenuItem = { id, label, enabled: (o.enabled ?? true) && run !== undefined };
  if (o.accelerator !== undefined) out.accelerator = o.accelerator;
  if (run) out.click = () => run();
  return out;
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
