import { useSyncExternalStore } from 'react';
import { getBridge } from '../bridge';

/** Where versions before the setting `dev_mode` kept it. */
const OLD_KEY = 'ef.devMode';

/** Until followDevMode has read it: off in the shipped app (`vite build --mode app`), on in the dev server, tests and e2e builds. */
let mode = import.meta.env.MODE !== 'app';
const listeners = new Set<() => void>();

function show(on: boolean): void {
  if (mode === on) return;
  mode = on;
  listeners.forEach((fn) => fn());
}

/** Follows the saved mode; a mode the page storage still holds is saved first. */
export async function followDevMode(): Promise<void> {
  const { surface, settings, desktop } = getBridge();
  if (surface === 'stack') return void desktop.onState((s) => show(s.devMode === true));
  const old = localStorage.getItem(OLD_KEY);
  if (surface === 'main' && old !== null) {
    const saved = await settings.save({ dev: old === '1' }).then((r) => !r.error, () => false);
    if (saved) localStorage.removeItem(OLD_KEY);
  }
  // An unreadable config.json leaves it as it is; the settings page says so.
  const read = () => settings.read().then((s) => show(s.saved.dev === true), () => {});
  settings.onChange(({ ids }) => { if (ids.includes('dev')) void read(); });
  await read();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useDevMode(): boolean {
  return useSyncExternalStore(subscribe, () => mode);
}

export function setDevMode(on: boolean): void {
  localStorage.removeItem(OLD_KEY);
  show(on);
}
