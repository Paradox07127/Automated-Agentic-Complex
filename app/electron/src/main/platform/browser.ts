// Where the browsers find the native messaging host; apart from index.ts, which browser-host.ts imports.
import { homedir } from 'node:os';
import { HOST_KEYS, macHostKeys, manifestDirs, regExe, type RegistryPort } from '../browser-host.ts';
import { shellPlatform } from './index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** `syncBrowserHost`'s registry and keys: HKCU's keys through reg.exe on Windows; the macOS browsers' NativeMessagingHosts
 *  directories. */
export function browserHostPlaces(platform: ShellPlatform = shellPlatform()): { registry: RegistryPort; keys: readonly string[] } {
  return platform === 'windows' ? { registry: regExe(), keys: HOST_KEYS } : { registry: manifestDirs(), keys: macHostKeys(homedir()) };
}
