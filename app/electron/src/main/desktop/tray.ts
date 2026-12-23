import type { Rectangle } from 'electron';
import type { Rect } from '../../common/placement.ts';

export interface TrayPorts {
  desktop: { readonly consoleOpen: boolean; openConsole(statusItem: Rect | null): void; closeConsole(): void } | null;
  toPlacement(bounds: Rectangle): Rect;
  popUpMenu(): void;
  log(line: string): void;
}

export function trayClick(right: boolean, bounds: Rectangle, ports: TrayPorts): void {
  const desktop = ports.desktop;
  if (right) {
    ports.log('STATUS_MENU source=right_click');
    desktop?.closeConsole();
    ports.popUpMenu();
  } else if (!desktop) {
    ports.popUpMenu();
  } else if (desktop.consoleOpen) {
    desktop.closeConsole();
  } else {
    desktop.openConsole(ports.toPlacement(bounds));
  }
}
