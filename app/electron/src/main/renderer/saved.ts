// What a settings save sends the running renderer: OpsContext.saved's `renderLive`.
import { liveRenderPayload } from '../../common/camera-model.ts';
import { shellPlatform } from '../platform/index.ts';
import type { CommandResult } from './link.ts';

/** `settings`' live render values as one `set_render`; one that fails or is not sent restarts her. `keys`: for the log. */
export function sendLiveRender(link: { sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean } | null,
  settings: Record<string, unknown>,
  keys: string[], restartAvatar: () => void, log: (line: string) => void): void {
  const fallback = (why: string) => {
    log(`render live fallback keys=${keys.join(',')} why=${why}`);
    restartAvatar();
  };
  const sent = link?.sendSetRender(liveRenderPayload(settings, shellPlatform()), (r) => { if (!r.ok) fallback(r.reason); }) ?? false;
  if (!sent) fallback('not_sent');
}
