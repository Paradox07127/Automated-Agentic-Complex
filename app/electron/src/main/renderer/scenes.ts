// Both the picker and the renderer resolve local scenes from the same directory.
// Only read labels here. Image decoding belongs to the selected scene's native host.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function localScenes(support: string | null, selected = '') {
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
      const name: unknown = JSON.parse(readFileSync(file, 'utf8')).display?.name;
      return [{ value, label: typeof name === 'string' && name.trim() ? name.trim() : value, file }];
    } catch {
      return [];
    }
  });
}
