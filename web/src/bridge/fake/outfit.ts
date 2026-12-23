// The fake bridge's imported appearance: the `returns/avatar.json` sample `character.importOutfit` adds, per character.
import type { CharacterAppearance, RuntimeSnapshot, BridgeError, AgenticComplexBridge } from '../protocol';
import { guardCharacter } from './motion';

const OUTFIT: CharacterAppearance = { id: 'mod_1a2b3c4d', name: '示例外观', desc: '导入的外观', kind: 'imported' };
/** One switch of the mod could not be made switchable. */
const WARNINGS = ['setting_fixed:glow'];

/** `character.importOutfit` and `removeOutfit` on the `current()` character; `looks(id)` is what it added to that character's appearances. */
export function fakeOutfit(current: () => string, avatar: RuntimeSnapshot['avatar']) {
  const owners = new Set<string>();
  const mine = guardCharacter(current);
  const ops: Pick<AgenticComplexBridge['character'], 'importOutfit' | 'removeOutfit'> = {
    importOutfit: async () => {
      owners.add(current());
      return { ok: true, appearance: { id: OUTFIT.id, name: OUTFIT.name }, warnings: [...WARNINGS] };
    },
    removeOutfit: async (c, id) => {
      mine(c);
      if (id !== OUTFIT.id || !owners.has(current())) {
        throw { code: 'not_imported', detail: `${current()} has no imported appearance ${id}` } satisfies BridgeError;
      }
      owners.delete(current());
      if (avatar.appearance === id) avatar.appearance = 'default';
      return { ok: true, appearance: { id } };
    },
  };
  const looks = (id: string): CharacterAppearance[] => (owners.has(id) ? [{ ...OUTFIT, warnings: [...WARNINGS] }] : []);
  return { ops, looks };
}
