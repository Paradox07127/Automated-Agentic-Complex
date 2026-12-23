// A dev deployment. tools/release/dev_deploy.py writes each deployment to a new directory under `dev_resources`' parent and
// renames `current` onto it; its dev-receipt.json `part` says what changed (`web`, `agentd` or `all`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isObject, parseJson } from '../common/json.ts';

interface DevReloadOptions {
  /** config.json `dev_resources`; null watches nothing. */
  devResources: string | null;
  /** The main window's and the desktop panels' pages load again. */
  reloadWeb(): void;
  /** agentd restarts. */
  restartBackend(): void;
  /** companion.log. */
  log(line: string): void;
}

export function devReload(o: DevReloadOptions): { stop(): void } | null {
  if (o.devResources === null) return null;
  const receiptPath = join(o.devResources, 'dev-receipt.json');
  const read = () => {
    try {
      return readFileSync(receiptPath, 'utf8');
    } catch {
      // None yet, or a deployment half switched.
      return '';
    }
  };
  const receiptOf = (text: string) => {
    const r = parseJson(text), { part, commit, dirty } = isObject(r) ? r : {};
    return { part, commit: `commit=${commit ?? 'none'}${dirty === true ? ' dirty' : ''}` };
  };
  let seen = read();
  o.log(`dev_resources ${o.devResources} ${receiptOf(seen).commit}`);
  const timer = setInterval(() => {
    const text = read();
    if (text === seen) return;
    seen = text;
    const { part, commit } = receiptOf(text);
    if (part !== 'web' && part !== 'agentd' && part !== 'all') return;
    o.log(`dev reload ${part} ${commit}`);
    if (part !== 'agentd') o.reloadWeb();
    if (part !== 'web') o.restartBackend();
  }, 1000);
  return { stop: () => clearInterval(timer) };
}
