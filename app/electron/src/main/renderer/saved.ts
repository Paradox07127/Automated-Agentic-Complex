// What a settings save sends the running renderer: OpsContext.saved's `renderLive`.
import { liveRenderPayload } from '../../common/camera-model.ts';
import { shellPlatform } from '../platform/index.ts';
import type { CommandResult } from './link.ts';

/** `settings`' live render values, under the look of the dance she does, as one `set_render`; one that she refuses or that is not sent restarts her. A late ack is only
 *  logged: the message is in the ordered socket, and the watchdog ends a renderer that hangs. `keys`: for the log. */
export function sendLiveRender(link: { sendSetRender(payload: Record<string, unknown>, onResult?: (r: CommandResult) => void): boolean; readonly danceLook: Record<string, unknown> },
  settings: Record<string, unknown>,
  keys: string[], restartAvatar: () => void, log: (line: string) => void): void {
  const fallback = (why: string) => {
    log(`render live fallback keys=${keys.join(',')} why=${why}`);
    restartAvatar();
  };
  const sent = link.sendSetRender(liveRenderPayload({ ...settings, ...link.danceLook }, shellPlatform()), (r) => {
    if (r.ok) return;
    if (r.reason === 'timeout') log(`render live late keys=${keys.join(',')}`);
    else fallback(r.reason);
  });
  if (!sent) fallback('not_sent');
}
