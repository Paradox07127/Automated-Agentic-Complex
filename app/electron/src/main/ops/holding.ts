// A tool run that rewrites the current character's package: the
// switch is held while it runs, then she loads the new package where she stands.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { CharacterSwitch } from '../../common/switch.ts';
import type { AvatarHost } from './avatar.ts';
import type { OpsContext } from './context.ts';

export const listed = (host: Pick<AvatarHost, 'hello'>): string[] => host.hello?.capabilities ?? [];

/** Her package changed: she loads it again where she stands. */
export async function reloadAvatar(ctx: { switcher?: Pick<CharacterSwitch, 'reload'> | null; preview?: { packagesChanged(): void } | null }): Promise<void> {
  // The preview keeps each action's old bundle until told.
  ctx.preview?.packagesChanged();
  await ctx.switcher?.reload();
}

/** The current character; refused while a switch or another import runs. */
export function idleCharacter(link: AvatarHost, sw: NonNullable<OpsContext['switcher']>): string {
  const character = link.currentCharacter;
  if (character === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
  if (sw.busy || sw.held) throw new BridgeFailure('busy', i18n.t('appMain:shared.switchingOrImporting'));
  return character;
}

/** `body` on the current character while no switch or other import can start. */
export async function holdingMotions<T>(link: AvatarHost, sw: NonNullable<OpsContext['switcher']>,
  body: (character: string) => Promise<T>): Promise<T> {
  const character = idleCharacter(link, sw);
  sw.held = true;
  try {
    return await body(character);
  } finally {
    sw.held = false;
  }
}
