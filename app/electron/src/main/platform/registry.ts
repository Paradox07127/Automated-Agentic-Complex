import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { windowsFolders } from './index.ts';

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
