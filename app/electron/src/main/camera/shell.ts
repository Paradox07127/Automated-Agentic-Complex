// The camera and the poses as index.ts wires them to the host link.
import { afterSeconds } from '../../common/sleep.ts';
import { configStore } from '../config-store.ts';
import type { HostLink } from '../renderer/link.ts';
import { CameraCloseupDriver } from './closeup.ts';
import { AvatarCamera, type CameraPorts } from './gesture.ts';
import { AvatarPoses } from './pose.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** Seconds without a sound after which a line of her own is over, though agentd did not say so: a stopped or failed one may send no receipt. */
const SILENCE = 10;

interface ShellCameraOptions extends CameraPorts {
  link: CameraPorts['link'] & Pick<HostLink, 'sendCloseup' | 'sendSetPose' | 'hidden' | 'hiddenLayers' | 'speaking' | 'on'>;
}

export interface ShellCamera {
  camera: AvatarCamera;
  closeup: CameraCloseupDriver;
  /** Give its `state` the link's onPoseState. */
  poses: AvatarPoses;
  /** Whether a line of her own goes on, from its first sound to the end of its last. */
  ownLine(goesOn: boolean): void;
  stop(): void;
}

export function shellCamera(o: ShellCameraOptions): ShellCamera {
  const settings = () => {
    try {
      return configStore.readStrict(o.configPath);
    } catch (e) {
      o.log(`camera: config.json unreadable: ${errorText(e)}`);
      return null;
    }
  };
  const camera = new AvatarCamera(o, settings);
  const closeup = new CameraCloseupDriver({ setting: () => settings()?.render_camera_auto_closeup, link: o.link });
  let heard = () => {};
  const unlink = o.link.on((e) => {
    if (e.kind === 'hello' || e.kind === 'lost') { heard(); closeup.end(); camera.interrupt(); }
    if (e.kind === 'character' && e.event.kind !== 'failed') camera.interrupt();
    if (e.kind !== 'message') return;
    if (e.message.type === 'reaction') closeup[e.message.phase](e.message.trigger);
    if (e.message.type !== 'playback') return;
    heard();
    if (!o.link.speaking && closeup.holdsSpeech) heard = afterSeconds(SILENCE, () => closeup.ended('speech'));
  });
  const poses = new AvatarPoses(o);
  return {
    camera, closeup, poses,
    ownLine: (goesOn) => {
      if (!goesOn) { heard(); closeup.ended('speech'); }
      else if (o.link.speaking) closeup.began('speech');
    },
    stop: () => { unlink(); heard(); closeup.end(); },
  };
}
