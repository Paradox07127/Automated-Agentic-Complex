import { WIPE } from './groups/Data';
import type { ModelInit } from './model';

/** Initial model state per `?demo=` so every state opens by URL. Confirm demos are opened by the page. */
export function demoInit(demo: string | null): ModelInit {
  const init: ModelInit = {};
  if (demo === 'confirm-wipe') init.confirm = { ...WIPE, onConfirm: () => undefined };
  return init;
}
