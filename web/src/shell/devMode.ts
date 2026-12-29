import { useSyncExternalStore } from 'react';
import { getBridge } from '../bridge';

/** Until followDevMode has read it: off in the shipped app (`vite build --mode app`), on in the dev server, tests and e2e builds. */
let mode = import.meta.env.MODE !== 'app';
const listeners = new Set<() => void>();

export function setDevMode(on: boolean): void {
  if (mode === on) return;
  mode = on;
  listeners.forEach((fn) => fn());
}

/** Follows the saved mode. */
export async function followDevMode(): Promise<void> {
  const { surface, settings, desktop } = getBridge();
  if (surface === 'stack') return void desktop.onState((s) => setDevMode(s.devMode === true));
  // An unreadable config.json leaves it as it is; the settings page says so.
  const read = () => settings.read().then((s) => setDevMode(s.saved.dev === true), () => {});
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
