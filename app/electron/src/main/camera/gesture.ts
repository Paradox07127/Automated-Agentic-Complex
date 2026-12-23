// Her camera as the user moves it: ⌘ drag, ⌘ wheel or pinch on her (`camera_gesture`) and 调整镜头's camera mode go out as live
// values and are saved to config.json at the end.
import type { Box } from '../../common/c3.ts';
import type { CameraValue } from '../../../../../protocol/ui-bridge/desktop.mts';
import { cameraSettings, committed, type Framing, gestured, savedCamera, ZOOM } from '../../common/camera-model.ts';
import { configStore } from '../config-store.ts';
import type { CameraGesture, HostLink } from '../renderer/link.ts';
import { shellPlatform } from '../platform/index.ts';
import { sendLiveRender } from '../renderer/saved.ts';
import type { CameraOverlayWindow } from './overlay.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export interface CameraPorts {
  link: Pick<HostLink, 'capabilities' | 'lastPipeline' | 'connected' | 'sendCameraLive' | 'sendSetRender'>;
  configPath: string;
  /** Merges `values` into config.json as a settings save does; throws when it is not written. */
  save(values: Record<string, string | number | boolean>): void;
  /** Tells open settings pages which config.json keys changed. */
  settingsChanged?(keys: string[]): void;
  restartAvatar(): void;
  /** Her figure's box in C3 global points; null without one. */
  figure(): Box | null;
  /** Makes 调整镜头's window on the camera its values go to; null while there is none. */
  overlay: ((camera: AvatarCamera) => Pick<CameraOverlayWindow, 'open' | 'begin'>) | null;
  log(line: string): void;
}

export class AvatarCamera {
  private readonly ports: CameraPorts;
  /** config.json as saved now; `{}` when it cannot be read. */
  private readonly settings: () => Record<string, unknown>;
  private readonly overlay: Pick<CameraOverlayWindow, 'open' | 'begin'> | null;
  /** The camera of the open `camera_gesture` and the framing it began in; null between gestures. */
  private gestureValue: { value: CameraValue; framing: Framing } | null = null;

  constructor(ports: CameraPorts, settings: () => Record<string, unknown>) {
    this.ports = ports;
    this.settings = settings;
    this.overlay = ports.overlay?.(this) ?? null;
  }

  /** 调整镜头. False when the avatar does not list `camera_free` or has no figure. */
  begin(): boolean {
    const { link } = this.ports, visual = this.ports.figure();
    if (!link.capabilities.includes('camera_free') || this.overlay === null || visual === null) return false;
    const zoom = (link.lastPipeline?.render as { camera?: { closeup_zoom?: unknown } } | undefined)?.camera?.closeup_zoom;
    const { value, framing } = savedCamera(this.settings(), shellPlatform());
    this.overlay.begin(visual, value, typeof zoom === 'number' && zoom >= ZOOM[0] && zoom <= ZOOM[1] ? zoom : null, framing);
    return true;
  }

  /** Goes out as camera mode's live values do and is saved at `ended` as 完成 saves. Ignored while camera mode is open. */
  gesture(g: CameraGesture): void {
    if (this.overlay?.open) {
      this.gestureValue = null;
      return;
    }
    const start = (g.phase === 'began' ? null : this.gestureValue) ?? savedCamera(this.settings(), shellPlatform());
    const { framing } = start, value = gestured(start.value, g.dx, g.dy, g.zoom, framing);
    if (g.phase === 'ended') {
      this.gestureValue = null;
      this.commit(committed(value, framing), framing);
      return;
    }
    this.gestureValue = { value, framing };
    if ((Object.keys(value) as (keyof CameraValue)[]).some((k) => value[k] !== start.value[k])) this.live(value);
  }

  /** Camera mode's live value. */
  live(v: CameraValue): void {
    const { yaw, pitch, zoom, distance, fov, head, size, rise, cover } = v;
    this.ports.link.sendCameraLive(yaw, pitch, zoom, distance !== undefined && fov !== undefined ? { distance, fov, head, size, rise, cover } : undefined);
  }

  /** Camera mode cancelled after a live value went out: the saved camera again. */
  cancelled(): void {
    this.sendSaved([], this.settings());
  }

  /** 完成: writes the camera keys of `framing`, the one the edit began in, to config.json, tells open settings pages and sends
   *  the saved settings live. */
  commit(v: CameraValue, framing: Framing): void {
    let old: Record<string, unknown>, changes: Record<string, number | boolean>;
    try {
      old = configStore.readStrict(this.ports.configPath);
      changes = Object.fromEntries(Object.entries(cameraSettings(v, framing)).filter(([key, value]) => old[key] !== value));
      if (Object.keys(changes).length > 0) this.ports.save(changes);
    } catch (e) {
      return this.ports.log(`camera: config.json not written: ${errorText(e)}`);
    }
    const keys = Object.keys(changes);
    if (keys.length > 0) this.ports.settingsChanged?.(keys.toSorted());
    // Live samples moved her even when the save changed nothing.
    this.sendSaved(keys, { ...old, ...changes });
  }

  /** The saved settings as one `set_render` with `req`; restarts the avatar when that fails, as a settings save does. */
  private sendSaved(keys: string[], settings: Record<string, unknown>): void {
    sendLiveRender(this.ports.link, settings, keys, () => this.ports.restartAvatar(), (line) => this.ports.log(`camera ${line}`));
  }
}
