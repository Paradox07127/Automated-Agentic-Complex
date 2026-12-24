// What a preview `load` needs of a character package.
import { BridgeFailure } from '../../common/bridge.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { traits } from '../platform/index.ts';
import type { Roster } from '../roster.ts';

export interface MotionLibrary {
  /** The package file. */
  package: string;
  /** Its overlay directory; null while it has none. */
  overlay: string | null;
  character: string;
  /** The actor archive's clips in order, each with the first playable action that lists it. */
  clips: { clip: string; actionID: string | null }[];
}

/** Null when the library has no such character; throws a BridgeFailure of an errors.json code when her package has nothing the
 *  preview can play. */
export async function loadMotionLibrary(roster: Pick<Roster, 'preview'>, character: string, platform: ShellPlatform): Promise<MotionLibrary | null> {
  const found = await roster.preview(character);
  if (found === null) return null;
  // efw previews only a character whose bundle entry names its frame table.
  if (traits(platform).rendererNeedsVulkanFrame && !found.vulkan_frame) throw new BridgeFailure('pack_frame_missing', `no vulkan_frame for ${character}`);
  return { package: found.package, overlay: found.overlay, character, clips: found.clips.map(({ clip, action }) => ({ clip, actionID: action })) };
}
