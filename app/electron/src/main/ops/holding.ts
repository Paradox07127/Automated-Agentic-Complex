// A tool run that rewrites the current character's package: the
// switch is held while it runs, then the renderer restarts on the new package. `avatar.motionChain.apply` and the import ops.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { sleep } from '../../common/sleep.ts';
import type { AvatarHost } from './avatar.ts';
import type { OpsContext } from './context.ts';

/** What she lists in her hello; empty without one. */
export const listed = (host: Pick<AvatarHost, 'hello'>): string[] => host.hello?.capabilities ?? [];

/** `reloadAvatar`: restarts the renderer and waits until it is back, at most a minute. `ctx` is an OpsContext's, or the shell's
 *  own for the MMD sync. */
export async function reloadAvatar(ctx: { switcher?: { readonly busy: boolean } | null; supervisor: { restartAvatar?(): void } | null;
  log(line: string): void; }, link: Pick<AvatarHost, 'hello'>): Promise<void> {
  while (ctx.switcher?.busy) await sleep(100);
  // The new renderer can connect within one poll, so her hello may never read as null.
  const before = link.hello;
  ctx.supervisor?.restartAvatar?.();
  // No renderer was connected (a text-only character): none comes back to wait for.
  if (before === null) return;
  const deadline = Date.now() + 60_000;
  let dropped = false;
  while (Date.now() < deadline) {
    if (link.hello !== before) dropped = true;
    if (dropped && link.hello !== null && listed(link).includes('actions')) return;
    await sleep(100);
  }
  ctx.log('avatar not back 60 s after the motion import');
}

/** `holdingMotions`: `body` on the current character while no switch or other import can start. */
export async function holdingMotions<T>(link: AvatarHost, sw: NonNullable<OpsContext['switcher']>,
  body: (character: string) => Promise<T>): Promise<T> {
  const character = link.currentCharacter;
  if (character === null) throw new BridgeFailure('internal', i18n.t('appMain:shared.notConnected'));
  if (sw.busy || sw.held) throw new BridgeFailure('busy', i18n.t('appMain:shared.switchingOrImporting'));
  sw.held = true;
  try {
    return await body(character);
  } finally {
    sw.held = false;
  }
}
