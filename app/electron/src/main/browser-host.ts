// The browser extension's native messaging host: Chrome and Edge on Windows find its manifest through HKCU, Chromium
// browsers on macOS in their NativeMessagingHosts directory. Written at each agentd start while the plug-in that reads the
// browser is on, removed once it is off.
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, win32 } from 'node:path';
import { nativeHostScript } from '../common/onboarding.ts';
import { makeOwnerExecutable, windowsFolders } from './platform/index.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

export const HOST_NAME = 'local.agenticcomplex.agentd';
export const HOST_KEYS = [`HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`];

/** macOS browsers' user data directories, under ~/Library/Application Support. */
const MAC_BROWSERS = ['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser'];

/** The NativeMessagingHosts directories of the macOS browsers whose user data directory is there. */
export function macHostKeys(home: string): string[] {
  const support = join(home, 'Library', 'Application Support');
  return MAC_BROWSERS.filter((b) => existsSync(join(support, b))).map((b) => join(support, b, 'NativeMessagingHosts'));
}

/** Where a browser finds the manifest: a registry key's default value, or a directory holding a copy of it. */
export interface RegistryPort {
  /** Sets the key's value `name`; without one, its default value. */
  set(key: string, value: string, name?: string): Promise<void>;
  /** Fails when the key is not there. */
  remove(key: string): Promise<void>;
}

/** RegistryPort over Windows's reg.exe. */
export function regExe(env: NodeJS.ProcessEnv = process.env): RegistryPort {
  const reg = win32.join(windowsFolders(env).systemRoot, 'System32', 'reg.exe');
  const run = (args: string[]) => new Promise<void>((resolve, reject) =>
    execFile(reg, args, { windowsHide: true }, (e) => (e ? reject(e) : resolve())));
  return { set: (key, value, name) => run(['add', key, ...(name === undefined ? ['/ve'] : ['/v', name]), '/t', 'REG_SZ', '/d', value, '/f']), remove: (key) => run(['delete', key, '/f']) };
}

/** Takes `keys` away before Velopack's uninstaller ends the process, which it does as soon as its hook returns; a key that
 *  is not there is passed over. */
export function removeHostKeysSync(keys: readonly string[], remove: (key: string) => void = (key) =>
  execFileSync(win32.join(windowsFolders(process.env).systemRoot, 'System32', 'reg.exe'), ['delete', key, '/f'],
    { windowsHide: true, stdio: 'ignore' })): void {
  for (const key of keys) {
    try { remove(key); } catch { /* not there */ }
  }
}

/** RegistryPort over macOS NativeMessagingHosts directories: `set` copies the manifest into the directory. */
export function manifestDirs(): RegistryPort {
  return {
    set: async (dir, manifest) => { mkdirSync(dir, { recursive: true }); copyFileSync(manifest, join(dir, basename(manifest))); },
    remove: async (dir) => rmSync(join(dir, `${HOST_NAME}.json`)),
  };
}

export interface BrowserHostOptions {
  /** `<support>/native-host` gets the manifest and the `.cmd` it names. */
  supportDir: string;
  agentdStateDir: string;
  /** The component Python (`python.exe`) and its flags. */
  python: string;
  pythonFlags: string[];
  /** agent/browser/native_host.py; `extension-origin` beside it names the extension. */
  script: string;
  registry: RegistryPort;
  /** HOST_KEYS on Windows, macHostKeys on macOS. */
  keys: readonly string[];
  platform: ShellPlatform;
  log(line: string): void;
}


/** Registers the host for the browsers when `on` and the script is there; else takes a registration made before away. */
export async function syncBrowserHost(on: boolean, o: BrowserHostOptions): Promise<void> {
  const dir = join(o.supportDir, 'native-host'), manifest = join(dir, `${HOST_NAME}.json`);
  const script = existsSync(o.script);
  if (on && !script) o.log(`BROWSER_HOST not registered: ${o.script} missing`);
  if (!on || !script) {
    if (!existsSync(manifest)) return;
    for (const key of o.keys) await o.registry.remove(key).catch((e: unknown) => o.log(`BROWSER_HOST ${key} not removed: ${errorText(e)}`));
    rmSync(dir, { recursive: true, force: true });
    o.log('BROWSER_HOST removed');
    return;
  }
  try {
    const origin = readFileSync(join(dirname(o.script), 'extension-origin'), 'utf8').trim();
    const cmd = nativeHostScript(o.python, o.pythonFlags, o.script, o.agentdStateDir, o.platform), wrapper = join(dir, cmd.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(wrapper, cmd.text);
    makeOwnerExecutable(wrapper, o.platform);
    writeFileSync(manifest, `${JSON.stringify({ name: HOST_NAME, description: 'Agentic Complex agentd browser bridge', path: wrapper,
      type: 'stdio', allowed_origins: [origin] }, null, 2)}\n`);
    for (const key of o.keys) await o.registry.set(key, manifest);
    o.log(`BROWSER_HOST registered ${manifest}`);
  } catch (e) {
    o.log(`BROWSER_HOST not registered: ${errorText(e)}`);
  }
}
