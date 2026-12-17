// A project contributes geometry to the current avatar host. No project code is executed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { floorPosition } from './scenes.ts';

export const studioPrefix = 'studio:';

export interface StudioScene {
  value: string;
  label: string;
  id: string;
  /** The current character's draw tables; '' for a room. */
  geometry: string;
  /** A room package directory: one room drawn for every character. Absent for a per-character scene. */
  room?: string;
  position: ReturnType<typeof floorPosition>;
}

export function studioScenes(support: string | null, character: string | null | undefined, selected = ''): StudioScene[] {
  if (!support || !character || /[\\/]/.test(character) || character === '.' || character === '..'
    || (selected && !selected.startsWith(studioPrefix))) return [];
  const dir = join(support, 'scene-projects');
  let names: string[];
  try { names = selected ? [selected.slice(studioPrefix.length)] : readdirSync(dir).sort(); }
  catch { return []; }
  return names.flatMap((id) => {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id) || id === 'charinfo') return [];
    try {
      const geometry = join(dir, id, 'geometry'), room = join(dir, id, 'room');
      const scene = JSON.parse(readFileSync(join(dir, id, 'scene.json'), 'utf8'));
      if (typeof scene.label !== 'string' || !scene.label.trim()) return [];
      // The room's own camera frames her; the renderer places her inside it.
      if (existsSync(join(room, 'room.json'))) return [{ id, value: studioPrefix + id, label: scene.label.trim(), geometry: '', room, position: null }];
      if (scene.character !== character) return [];
      // Both outfit variants share the same authored floor and camera framing.
      const { box } = JSON.parse(readFileSync(join(geometry, character, 'base', 'interaction', 'stage.json'), 'utf8'));
      const position = floorPosition({ ...box, aspect: [box.aspect, 1], placement: scene.placement ?? { u: 0.5, scale: 0.94 } });
      return [{ id, value: studioPrefix + id, label: scene.label.trim(), geometry, position }];
    } catch { return []; }
  });
}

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

export function activeStudio(settings: Record<string, unknown>): string | null {
  const plugins = settings.plugins as Record<string, unknown> | undefined;
  return plugins?.scene_studio === true && settings.scene_mode === 'box'
    && typeof settings.scene_id === 'string' && settings.scene_id.startsWith(studioPrefix) ? settings.scene_id : null;
}

/** The room scene selected for the character page's preview: scene_studio on, scene_mode box and a studio scene with a room
 *  package; null otherwise. */
export function previewRoom(settings: Record<string, unknown>, support: string, character?: string): { id: string; dir: string } | null {
  const key = activeStudio(settings);
  const scene = key ? studioScenes(support, character, key)[0] : undefined;
  return scene?.room ? { id: scene.id, dir: scene.room } : null;
}

export function selectedStudio(settings: Record<string, unknown>, support: string, character?: string) {
  const key = activeStudio(settings);
  return key ? studioScenes(support, character, key)[0] : undefined;
}
