// The camera and the poses as index.ts wires them to the host link.
import { configStore } from '../config-store.ts';
import type { HostLink } from '../renderer/link.ts';
import { CameraCloseupDriver } from './closeup.ts';
import { AvatarCamera, type CameraPorts } from './gesture.ts';
import { AvatarPoses } from './pose.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

interface ShellCameraOptions extends CameraPorts {
  link: CameraPorts['link'] & Pick<HostLink, 'sendCloseup' | 'sendSetPose' | 'hidden' | 'hiddenLayers' | 'speaking' | 'on'>;
}

export interface ShellCamera {
  camera: AvatarCamera;
  closeup: CameraCloseupDriver;
  /** Give its `state` the link's onPoseState. */
  poses: AvatarPoses;
  /** She said the first sound of a clause of a line of her own. */
  spokeUp(): void;
  stop(): void;
}

export function shellCamera(o: ShellCameraOptions): ShellCamera {
  const settings = () => {
    try {
      return configStore.readStrict(o.configPath);
    } catch (e) {
      o.log(`camera: config.json unreadable: ${errorText(e)}`);
      return {};
    }
  };
  const camera = new AvatarCamera(o, settings);
  const closeup = new CameraCloseupDriver({ setting: () => settings().render_camera_auto_closeup, link: o.link });
  const unlink = o.link.on((e) => {
    if (e.kind === 'hello' || e.kind === 'lost') closeup.end();
    if (e.kind !== 'message') return;
    if (e.message.type === 'reaction') closeup[e.message.phase](e.message.trigger);
    if (e.message.type === 'playback' && !o.link.speaking) closeup.ended('speech');
  });
  const poses = new AvatarPoses(o);
  return {
    camera, closeup, poses,
    // A clause may be over by the time agentd says whose it is.
    spokeUp: () => { if (o.link.speaking) closeup.began('speech'); },
    stop: () => { unlink(); closeup.end(); },
  };
}
