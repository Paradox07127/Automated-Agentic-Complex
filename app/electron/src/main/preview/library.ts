// What a preview `load` needs of a character package: its native bundle and the bundle's sha256 (on Windows the character
// directory efw takes as `--package` and its vulkan/frame.bin's sha256), and the archive clip that plays an action. Each
// document is read by its reference's file and must stay in the package.
import { dirname, resolve } from 'node:path';
import type { ShellPlatform } from '../../common/config.ts';
import { isObject } from '../../common/json.ts';
import { containedRealPath, loadCatalogCharacter, readJsonObject } from '../catalog.ts';

export interface MotionLibrary {
  /** The native bundle; on Windows the character directory. */
  bundle: string;
  /** The bundle's; on Windows its vulkan/frame.bin's, as the bundle entry's `vulkan_frame` records it. */
  sha256: string;
  character: string;
  /** The actor archive's clips in order, each with the first playable action that lists it. */
  clips: { clip: string; actionID: string | null }[];
}

type Json = Record<string, unknown>;

class MotionError extends Error {}

/** The library entry's package, or null when the catalog has no such character. */
export function loadMotionLibrary(catalog: string, characterID: string, platform: ShellPlatform = 'mac'): MotionLibrary | null {
  const onEscape = () => new MotionError('motion_path_escape');
  const onDocument = () => new MotionError('motion_document');
  const character = loadCatalogCharacter(catalog, characterID, { realpath: true, onEscape, onNonObject: onDocument });
  if (!character) return null;
  const { pkgDir: root, json: def } = character;
  const contained = (path: string) => containedRealPath(root, path, onEscape);
  const reference = (owner: string, raw: unknown) => {
    if (!isObject(raw) || typeof raw.file !== 'string') throw new MotionError('motion_reference');
    const path = contained(resolve(dirname(owner), raw.file));
    return { path, document: readJsonObject(path, onDocument) };
  };
  const render = isObject(def.components) ? def.components.render : undefined;
  if (!isObject(render) || !isObject(render.native_bundle) || typeof render.native_bundle.file !== 'string') {
    throw new MotionError('text_only_package');
  }
  const bundle = contained(resolve(root, render.native_bundle.file));
  const sha256 = typeof render.native_bundle.sha256 === 'string' ? render.native_bundle.sha256 : '';
  const native = readJsonObject(bundle, onDocument);
  const role = (Array.isArray(native.characters) ? native.characters : []).find((c: unknown) => isObject(c) && c.id === characterID);
  if (!isObject(role)) throw new MotionError('motion_role');
  const archive = reference(bundle, role.actor_archive).document;
  const { path: packPath, document: pack } = reference(bundle, role.presentation);
  const section = (name: string, file: string): Json | null => {
    const s = pack[name];
    const ref = isObject(s) && Array.isArray(s.data) ? s.data.find((d: unknown) => isObject(d) && d.file === file) : undefined;
    return ref === undefined ? null : reference(resolve(dirname(packPath), name, 'owner.json'), ref).document;
  };
  const actions: Json[] = [];
  for (const part of ['animation', 'interaction']) {
    const list = section(part, 'actions.json')?.actions;
    if (Array.isArray(list)) actions.push(...list.filter(isObject));
  }
  const firstAction = new Map<string, string | null>();
  for (const action of actions) {
    if (action.unavailable_reason !== undefined || action.section === 'move' || !Array.isArray(action.clips)) continue;
    for (const clip of action.clips) {
      if (typeof clip === 'string' && !firstAction.has(clip)) {
        firstAction.set(clip, typeof action.id === 'string' ? action.id : null);
      }
    }
  }
  const clips: MotionLibrary['clips'] = [];
  for (const row of Array.isArray(archive.clips) ? archive.clips : []) {
    if (!isObject(row) || typeof row.name !== 'string' || typeof row.length !== 'number') continue;
    const name = row.name;
    clips.push({ clip: name, actionID: firstAction.get(name) ?? null });
  }
  if (platform !== 'windows') return { bundle, sha256, character: characterID, clips };
  const frame = role.vulkan_frame;
  if (!isObject(frame) || typeof frame.file !== 'string' || typeof frame.sha256 !== 'string') throw new MotionError('motion_vulkan_frame');
  // The directory holding vulkan/, as config.ts's vulkanPackage.
  return { bundle: dirname(dirname(contained(resolve(dirname(bundle), frame.file)))), sha256: frame.sha256, character: characterID, clips };
}
