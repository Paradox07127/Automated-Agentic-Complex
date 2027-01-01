import type { App, Shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { shellPlatform } from './index.ts';
import { IDS } from '../../common/config.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** What these functions use of Electron; loaded on first use, so that a test can hand its own. */
export interface InstallationPorts { app: Pick<App, 'getName' | 'getPath'>; shell: Pick<Shell, 'readShortcutLink' | 'writeShortcutLink'> }
const electron = (): InstallationPorts => createRequire(import.meta.url)('electron');

export function installedWindowsLauncher(): string | null {
  if (shellPlatform() !== 'windows') return null;
  const current = dirname(process.execPath);
  const root = dirname(current);
  const launcher = join(root, `${electron().app.getName()}.exe`);
  return basename(current).toLowerCase() === 'current' && !existsSync(join(root, '.portable'))
    && existsSync(join(root, 'Update.exe')) && existsSync(launcher) ? launcher : null;
}

/** The desktop shortcut carries the AppUserModelID the process sets and the Start menu's shortcut has, so that a taskbar pin
 *  made from either is one button. One the app made without it gets it. */
export function windowsDesktopShortcut(launcher: string, log: (line: string) => void, enabled?: boolean,
  { app, shell }: InstallationPorts = electron()): boolean {
  const folder = app.getPath('desktop');
  const shortcut = join(folder, `${app.getName()}.lnk`);
  const matches = () => {
    if (!lstatSync(shortcut, { throwIfNoEntry: false })?.isFile()) return false;
    try {
      const link = shell.readShortcutLink(shortcut);
      const target = resolve(link.target).toLowerCase();
      const ours = target === launcher.toLowerCase() || target === process.execPath.toLowerCase();
      if (ours && link.appUserModelId !== IDS.appId && !shell.writeShortcutLink(shortcut, 'update', { target: link.target, appUserModelId: IDS.appId })) {
        log(`desktop shortcut ${shortcut} kept without its AppUserModelID`);
      }
      return ours;
    } catch (e) {
      log(`desktop shortcut ${shortcut} not read: ${errorText(e)}`);
      return false;
    }
  };
  const owned = matches();
  if (enabled === undefined || enabled === owned) return owned;
  if (!enabled) {
    rmSync(shortcut);
    return false;
  }
  const temporary = join(folder, `.${randomUUID()}.lnk`);
  try {
    if (!shell.writeShortcutLink(temporary, 'create',
      { target: launcher, cwd: dirname(launcher), icon: launcher, iconIndex: 0, appUserModelId: IDS.appId })) {
      throw new Error('Windows did not write the shortcut');
    }
    copyFileSync(temporary, shortcut, constants.COPYFILE_EXCL);
  } finally {
    rmSync(temporary, { force: true });
  }
  return matches();
}
