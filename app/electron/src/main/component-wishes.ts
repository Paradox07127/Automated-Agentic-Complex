// `component-wishes.json` in the support directory: the downloads a page asked for, until each is installed, canceled or failed.
import { join } from 'node:path';
import type { InstallWishes } from '../common/start-installs.ts';
import { readJson, writeJson } from './files.ts';

export const wishFile = (supportDir: string, log: (line: string) => void) => {
  const path = join(supportDir, 'component-wishes.json');
  let writable = false;
  return {
    read: () => {
      const saved = readJson(path, log);
      writable = saved !== null;
      return (saved ?? {}) as InstallWishes;
    },
    write: (wishes: InstallWishes) => { if (writable) writeJson(path, wishes, log); },
  };
};
