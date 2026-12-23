// The fake bridge's imported appearance: the `returns/avatar.json` sample `character.importOutfit` adds, per character.
import type { CharacterAppearance, RuntimeSnapshot, BridgeError, AgenticComplexBridge } from '../protocol';
import { guardCharacter } from './motion';

const OUTFIT: CharacterAppearance = { id: 'mod_1a2b3c4d', name: '示例外观', desc: '导入的外观', kind: 'imported' };
/** One switch of the mod could not be made switchable. */
const WARNINGS = ['setting_fixed:glow'];

/** `character.importOutfit`, `outfitFolder` and `removeOutfit` on the `current()` character; `looks(id)` is what it added to that character's appearances;
 *  `waiting`: two outfits her package lacks. */
export function fakeOutfit(current: () => string, avatar: RuntimeSnapshot['avatar'], waiting: boolean) {
  const missing = new Map(waiting ? [['mod_ink', { id: 'mod_ink', name: '水墨外观', folder: false }], ['mod_rain', { id: 'mod_rain', name: '雨衣', folder: true }]] as const : []);
  const owners = new Set<string>(), made: CharacterAppearance[] = [];
  const mine = guardCharacter(current);
  const ops: Pick<AgenticComplexBridge['character'], 'importOutfit' | 'outfitFolder' | 'removeOutfit'> = {
    importOutfit: async () => {
      owners.add(current());
      return { ok: true, appearance: { id: OUTFIT.id, name: OUTFIT.name }, warnings: [...WARNINGS] };
    },
    outfitFolder: async (_, id) => {
      const name = missing.get(id as 'mod_ink')?.name ?? OUTFIT.name;
      if (missing.delete(id as 'mod_ink')) made.push({ ...OUTFIT, id, name, warnings: [] });
      return { ok: true, appearance: { id, name }, warnings: [] };
    },
    removeOutfit: async (c, id) => {
      mine(c);
      if (missing.delete(id as 'mod_ink')) return { ok: true, appearance: { id } };
      if (id !== OUTFIT.id || !owners.has(current())) {
        throw { code: 'not_imported', detail: `${current()} has no imported appearance ${id}` } satisfies BridgeError;
      }
      owners.delete(current());
      if (avatar.appearance === id) avatar.appearance = 'default';
      return { ok: true, appearance: { id } };
    },
  };
  const looks = (id: string): CharacterAppearance[] => [...(owners.has(id) ? [{ ...OUTFIT, warnings: [...WARNINGS] }] : []), ...(id === current() ? made : [])];
  return { ops, looks, missing };
}
