// A change of the character library: the switch is held while it runs, then she loads the new package where she stands.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { CharacterSwitch, SwitchOutcome } from '../../common/switch.ts';
import type { AvatarHost } from './avatar.ts';
import type { OpsContext } from './context.ts';

export const listed = (host: Pick<AvatarHost, 'hello'>): string[] => host.hello?.capabilities ?? [];

/** Her package changed: she loads it again where she stands. */
export async function reloadAvatar(ctx: { switcher?: Pick<CharacterSwitch, 'reload'> | null; preview?: { packagesChanged(): void } | null }): Promise<void> {
  // The preview keeps each action's old bundle until told.
  ctx.preview?.packagesChanged();
  await ctx.switcher?.reload();
}

/** `CharacterSwitch.hold` with the automatic dance sync out of its way. */
export async function holding<T>(ctx: OpsContext, body: (switchTo: (id: string) => Promise<SwitchOutcome>) => Promise<T>, wait?: AbortSignal): Promise<T> {
  if (!ctx.switcher) throw new BridgeFailure('failed', i18n.t('appMain:shared.noLink'));
  return ctx.switcher.hold((switchTo) => ctx.mmdSync?.sync.without(() => body(switchTo)) ?? body(switchTo), wait);
}
