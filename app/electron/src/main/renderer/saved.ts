// What a settings save sends the running renderer: OpsContext.saved's `renderLive`.
import { liveRenderPayload } from '../../common/camera-model.ts';
import { shellPlatform } from '../platform/index.ts';
import type { CommandResult } from './link.ts';

/** Each link's newest sendLiveRender. */
const newest = new WeakMap<object, number>();

/** `settings`' live render values as one `set_render`; one that fails or is not sent restarts her, but a late ack while the
 *  link holds sends it once more first, unless a newer save, which carries every value, went since. `keys`: for the log. */
export function sendLiveRender(link: { readonly connected: boolean;
  sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean } | null,
  settings: Record<string, unknown>,
  keys: string[], restartAvatar: () => void, log: (line: string) => void): void {
  const fallback = (why: string) => {
    log(`render live fallback keys=${keys.join(',')} why=${why}`);
    restartAvatar();
  };
  const payload = liveRenderPayload(settings, shellPlatform());
  const serial = link ? (newest.get(link) ?? 0) + 1 : 0;
  if (link) newest.set(link, serial);
  const send = (again: boolean): boolean => link?.sendSetRender(payload, (r) => {
    if (r.ok) return;
    if (r.reason === 'timeout' && newest.get(link) !== serial) return;
    // A connected renderer may only be busy; one that misses the resend too still beats but drops the setting.
    if (r.reason !== 'timeout' || !link.connected || again) return fallback(r.reason);
    log(`render live resend keys=${keys.join(',')} why=timeout`);
    if (!send(true)) fallback('not_sent');
  }) ?? false;
  if (!send(false)) fallback('not_sent');
}
