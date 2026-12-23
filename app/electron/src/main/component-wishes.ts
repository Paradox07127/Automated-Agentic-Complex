// `component-wishes.json` in the support directory: the downloads a page asked for, until each is installed, canceled or failed.
import { join } from 'node:path';
import type { InstallWishes } from '../common/start-installs.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { readJson, writeJson } from './files.ts';

export const wishFile = (supportDir: string, log: (line: string) => void) => {
  const path = join(supportDir, 'component-wishes.json');
  return {
    read: () => readJson(path, (v) => asObject(v) as InstallWishes | null, log) ?? {},
    write: (wishes: InstallWishes) => writeJson(path, wishes, log),
  };
};
