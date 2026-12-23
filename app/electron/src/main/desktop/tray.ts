import type { Rectangle } from 'electron';
import type { Rect } from '../../common/placement.ts';
import { trayOptionClick } from '../platform/index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export interface TrayPorts {
  desktop: { readonly consoleOpen: boolean; openConsole(statusItem: Rect | null): void; closeConsole(): void } | null;
  toPlacement(bounds: Rectangle): Rect;
  popUpMenu(): void;
  log(line: string): void;
}

export function trayClickOf(platform: ShellPlatform, right: boolean, keys: { altKey?: boolean }, bounds: Rectangle):
  { right: boolean; option: boolean; bounds: Rectangle } {
  return { right, option: trayOptionClick(platform) && keys.altKey === true, bounds };
}

export function trayClick(click: { right: boolean; option: boolean; bounds: Rectangle }, ports: TrayPorts): void {
  const desktop = ports.desktop;
  if (click.right || click.option) {
    ports.log(`STATUS_MENU source=${click.right ? 'right_click' : 'option_click'}`);
    desktop?.closeConsole();
    ports.popUpMenu();
  } else if (!desktop) {
    ports.popUpMenu();
  } else if (desktop.consoleOpen) {
    desktop.closeConsole();
  } else {
    desktop.openConsole(ports.toPlacement(click.bounds));
  }
}
