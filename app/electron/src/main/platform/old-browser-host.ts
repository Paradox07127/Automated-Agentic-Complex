// Earlier versions registered a native messaging host for a browser extension with the user's browsers.
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import type { RegistryPort } from './registry.ts';

const NAME = 'local.agenticcomplex.agentd';
const KEYS = ['Google\\Chrome', 'Microsoft\\Edge'].map((browser) => `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${NAME}`);
/** The browsers' user data directories, under ~/Library/Application Support. */
const MAC_BROWSERS = ['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser'];

/** Takes that registration away. `<support>/native-host` tells that there is one, and goes last. */
export async function removeBrowserHost(o: { supportDir: string; home: string; platform: ShellPlatform; registry(): Pick<RegistryPort, 'remove'>;
  log(line: string): void }): Promise<void> {
  const dir = join(o.supportDir, 'native-host');
  if (!existsSync(join(dir, `${NAME}.json`))) return;
  if (o.platform === 'windows') {
    const registry = o.registry();
    for (const key of KEYS) await registry.remove(key).catch((e: unknown) => o.log(`browser host: ${key} not removed: ${errorText(e)}`));
  } else {
    for (const browser of MAC_BROWSERS) {
      try {
        rmSync(join(o.home, 'Library', 'Application Support', browser, 'NativeMessagingHosts', `${NAME}.json`), { force: true });
      } catch (e) {
        o.log(`browser host: ${browser} not removed: ${errorText(e)}`);
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
  o.log('browser host removed');
}
