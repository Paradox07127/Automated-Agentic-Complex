// The camera and the poses as index.ts wires them to the host link.
import { bustBoxPayload } from '../../common/camera-model.ts';
import { configStore } from '../config-store.ts';
import type { HostLink, OfferedCapability } from '../renderer/link.ts';
import { CameraCloseupDriver, type SessionsWindow, watchSessionsShown } from './closeup.ts';
import { shellPlatform } from '../platform/index.ts';
import { AvatarCamera, type CameraPorts } from './gesture.ts';
import { AvatarPoses } from './pose.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** This shell sends `zoom`, `live`, `closeup`, the dance `track`, `framing`, 半身's `distance` and `fov`, and its box's `head`, `size`,
 *  `rise` and `edge`. */
export const CAMERA_OFFERS: readonly OfferedCapability[] = ['camera_free', 'camera_track', 'camera_bust', 'camera_lens'];

interface ShellCameraOptions extends CameraPorts {
  link: CameraPorts['link'] & Pick<HostLink, 'sendCloseup' | 'sendSetPose' | 'on'>;
  avatarPid(): number | null | undefined;
}

export interface ShellCamera {
  camera: AvatarCamera;
  closeup: CameraCloseupDriver;
  /** Give its `state` the link's onPoseState. */
  poses: AvatarPoses;
  /** Each main window: its sessions page drives the close-up. */
  mainWindow(win: SessionsWindow): void;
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
  const closeup = new CameraCloseupDriver({ setting: () => settings().render_camera_auto_closeup, link: o.link, avatarPid: o.avatarPid });
  const unlink = o.link.on((e) => {
    if (e.kind === 'hello' || e.kind === 'lost') closeup.refresh();
    if (e.kind === 'hello') o.link.sendSetRender(bustBoxPayload(settings(), shellPlatform()));
  });
  const poses = new AvatarPoses(o);
  return {
    camera, closeup, poses,
    mainWindow: (win) => watchSessionsShown(win, (shown) => closeup.panel(shown)),
    stop: () => { unlink(); closeup.stop(); },
  };
}
