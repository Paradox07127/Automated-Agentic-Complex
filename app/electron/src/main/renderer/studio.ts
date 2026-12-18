// The room packages that ship with the app.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** In a dev run, the directory laid out as a packaged app's `rooms`: `<dir>/<id>/room.json`. */
export const ROOMS_DIR_ENV = 'AAC_ROOMS_DIR';

/** The room package `id` that ships with the app: `<resources>/rooms/<id>` in a packaged app, under ROOMS_DIR_ENV in a dev
 *  run (`resources` null); null without its room.json. */
export function bundledRoom(id: string, resources: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const root = resources !== null ? join(resources, 'rooms') : env[ROOMS_DIR_ENV];
  if (!root || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) return null;
  const dir = resolve(root, id);
  return existsSync(join(dir, 'room.json')) ? dir : null;
}
