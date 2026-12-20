import { app, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { shellPlatform } from './index.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export function installedWindowsLauncher(executable = process.execPath): string | null {
  if (shellPlatform() !== 'windows') return null;
  const current = dirname(executable);
  const root = dirname(current);
  const launcher = join(root, `${app.getName()}.exe`);
  return basename(current).toLowerCase() === 'current' && !existsSync(join(root, '.portable'))
    && existsSync(join(root, 'Update.exe')) && existsSync(launcher) ? launcher : null;
}

export function windowsDesktopShortcut(launcher: string, log: (line: string) => void, enabled?: boolean): boolean {
  const folder = app.getPath('desktop');
  const shortcut = join(folder, `${app.getName()}.lnk`);
  const matches = () => {
    if (!existsSync(shortcut) || !lstatSync(shortcut).isFile()) return false;
    try {
      const target = resolve(shell.readShortcutLink(shortcut).target).toLowerCase();
      return target === launcher.toLowerCase() || target === process.execPath.toLowerCase();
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
    if (!shell.writeShortcutLink(temporary, 'create', { target: launcher, cwd: dirname(launcher), icon: launcher, iconIndex: 0 })) {
      throw new Error('无法创建桌面快捷方式');
    }
    copyFileSync(temporary, shortcut, constants.COPYFILE_EXCL);
  } finally {
    rmSync(temporary, { force: true });
  }
  return matches();
}
