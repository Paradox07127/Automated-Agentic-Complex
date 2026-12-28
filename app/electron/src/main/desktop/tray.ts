import type { Rectangle } from 'electron';
import type { Rect } from '../../common/placement.ts';

export interface TrayPorts {
  desktop: { toggleConsole(statusItem: Rect): void; closeConsole(reason: string): void } | null;
  toPlacement(bounds: Rectangle): Rect;
  popUpMenu(): void;
  log(line: string): void;
}

export function trayClick(right: boolean, bounds: Rectangle, ports: TrayPorts): void {
  const desktop = ports.desktop;
  if (right) {
    ports.log('STATUS_MENU source=right_click');
    desktop?.closeConsole('tray menu');
    ports.popUpMenu();
  } else if (!desktop) {
    ports.popUpMenu();
  } else {
    desktop.toggleConsole(ports.toPlacement(bounds));
  }
}
