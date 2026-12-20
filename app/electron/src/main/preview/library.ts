// What a preview `load` needs of a character package: the package file and its overlay directory, which both preview services
// open themselves, and the archive clip that plays an action. Each document is the package entry its reference names,
// relative to the entry that holds the reference.
import { statSync } from 'node:fs';
import { posix } from 'node:path';
import { BridgeFailure } from '../../common/bridge.ts';
import { isObject } from '../../common/json.ts';
import { loadCatalogCharacter, readEntryJson } from '../catalog.ts';
import { entryNameOk } from '../character-package.ts';
import { rendererNeedsVulkanFrame } from '../platform/index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export interface MotionLibrary {
  /** The package file. */
  package: string;
  /** Its overlay directory; null while it has none. */
  overlay: string | null;
  character: string;
  /** The actor archive's clips in order, each with the first playable action that lists it. */
  clips: { clip: string; actionID: string | null }[];
}

type Json = Record<string, unknown>;

/** The library entry's package, or null when the catalog has no such character; throws a BridgeFailure of an errors.json code
 *  when the package has nothing the preview can play. */
export function loadMotionLibrary(catalog: string, characterID: string, platform: ShellPlatform): MotionLibrary | null {
  const onDocument = () => new BridgeFailure('invalid_package', 'a package document is not a JSON object');
  const character = loadCatalogCharacter(catalog, characterID, { onNonObject: onDocument });
  if (!character) return null;
  const { package: pkg, json: def } = character;
  const read = (name: string) => {
    if (!entryNameOk(name)) throw new BridgeFailure('missing_or_escaping_file', `entry ${name} is outside the package`);
    return readEntryJson(pkg, name, onDocument);
  };
  const reference = (owner: string, raw: unknown) => {
    if (!isObject(raw) || typeof raw.file !== 'string') throw new BridgeFailure('invalid_package', `a reference in ${owner} names no file`);
    const name = posix.join(posix.dirname(owner), raw.file);
    return { name, document: read(name) };
  };
  const render = isObject(def.components) ? def.components.render : undefined;
  if (!isObject(render) || !isObject(render.native_bundle) || typeof render.native_bundle.file !== 'string') {
    throw new BridgeFailure('preview_pack_load_failed', 'a text-only package: character.json names no native_bundle');
  }
  const bundle = render.native_bundle.file;
  const native = read(bundle);
  const role = (Array.isArray(native.characters) ? native.characters : []).find((c: unknown) => isObject(c) && c.id === characterID);
  if (!isObject(role)) throw new BridgeFailure('invalid_package', `${bundle} lists no character ${characterID}`);
  const archive = reference(bundle, role.actor_archive).document;
  const { name: packName, document: pack } = reference(bundle, role.presentation);
  const section = (name: string, file: string): Json | null => {
    const s = pack[name];
    const ref = isObject(s) && Array.isArray(s.data) ? s.data.find((d: unknown) => isObject(d) && d.file === `${name}/${file}`) : undefined;
    return ref === undefined ? null : reference(packName, ref).document;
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
  // efw previews only a character whose bundle entry names its frame table.
  if (rendererNeedsVulkanFrame(platform) && (!isObject(role.vulkan_frame) || typeof role.vulkan_frame.file !== 'string')) {
    throw new BridgeFailure('pack_frame_missing', `${bundle} names no vulkan_frame for ${characterID}`);
  }
  const overlay = pkg.overlay !== null && statSync(pkg.overlay, { throwIfNoEntry: false })?.isDirectory() === true ? pkg.overlay : null;
  return { package: pkg.path, overlay, character: characterID, clips };
}
