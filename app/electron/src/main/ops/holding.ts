// A change of the character library: the switch is held while it runs, then she loads the new package where she stands.
import type { CharacterSwitch } from '../../common/switch.ts';

/** Her package changed: she loads it again where she stands. */
export async function reloadAvatar(ctx: { switcher: Pick<CharacterSwitch, 'reload'>; preview?: { packagesChanged(): void } | null }): Promise<void> {
  // The preview keeps each action's old bundle until told.
  ctx.preview?.packagesChanged();
  await ctx.switcher.reload();
}

