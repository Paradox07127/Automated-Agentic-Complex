// A portable copy's notification identity. Windows shows a toast only for an AppUserModelID it knows: the installed app's
// comes from its Start menu shortcut, a portable copy's from a key of its own under HKCU.
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import type { RegistryPort } from '../browser-host.ts';

export const NOTIFICATION_KEYS = 'HKCU\\Software\\Classes\\AppUserModelId';

/** Whether `executable` is in the directory of Velopack's Portable.zip, which has `.portable` beside `current`. */
export function portableWindowsCopy(executable: string, platform: ShellPlatform): boolean {
  const current = dirname(executable);
  return platform === 'windows' && basename(current).toLowerCase() === 'current' && existsSync(join(dirname(current), '.portable'));
}

/** Registers `id` with its name and, when the file is there, its icon. Again at each start: the copy may have moved. */
export async function registerNotifications(o: { id: string; name: string; icon: string; registry: RegistryPort; log(line: string): void }): Promise<void> {
  const key = `${NOTIFICATION_KEYS}\\${o.id}`;
  try {
    await o.registry.set(key, o.name, 'DisplayName');
    if (existsSync(o.icon)) await o.registry.set(key, o.icon, 'IconUri');
  } catch (e) {
    o.log(`notifications not registered: ${errorText(e)}`);
  }
}
