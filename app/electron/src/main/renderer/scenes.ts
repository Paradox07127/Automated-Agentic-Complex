// Both the picker and the renderer resolve local scenes from the same directory.
// Only read labels here. Image decoding belongs to the selected scene's native host.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Rect } from '../../common/placement.ts';

// A scene may specify where she stands the first time it opens. The box follows her until it meets
// a work-area edge (hc_stage_frame). An off-centre mark therefore pins the box to that side.
export function floorPosition(box: unknown) {
  if (!box || typeof box !== 'object') return null;
  const { aspect, height_fraction: height, floor_v: floor, placement } = box as Record<string, unknown>;
  if (!placement || typeof placement !== 'object' || !Array.isArray(aspect)) return null;
  const { u, scale } = placement as Record<string, unknown>;
  const fraction = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;
  if (!fraction(u) || !fraction(floor) || !fraction(height) || !height ||
      typeof scale !== 'number' || !(scale >= 0.5 && scale <= 2) ||
      !Number.isFinite(aspect[0]) || !Number.isFinite(aspect[1]) || aspect[0] <= 0 || aspect[1] <= 0) return null;
  const ratio = aspect[0] / aspect[1];
  return (r: Rect) => {
    const h = Math.min(r.h * height, r.w / ratio), w = h * ratio;
    const left = u === 0.5 ? (r.w - w) / 2 : u < 0.5 ? 0 : r.w - w;
    return { x: r.x + left + u * w, y: r.y + h * floor, scale };
  };
}

export function localScenes(support: string | null, selected = '', character?: string | null) {
  if (!support) return [];
  const root = join(support, 'scenes');
  let ids: string[];
  try {
    ids = selected ? [selected] : readdirSync(root).sort();
  } catch {
    return [];
  }
  return ids.flatMap((value) => {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) return [];
    const file = join(root, value, 'scene.json');
    try {
      const scene = JSON.parse(readFileSync(file, 'utf8'));
      const stage = scene.kind === 'stage3d';
      if (stage && (value === 'charinfo' || (character && scene.character !== character))) return [];
      if (stage && !existsSync(join(root, value, 'geometry'))) return [];
      const name: unknown = scene.display?.name;
      return [{ value, label: typeof name === 'string' && name.trim() ? name.trim() : value, file, stage, position: floorPosition(scene.box) }];
    } catch {
      return [];
    }
  });
}
