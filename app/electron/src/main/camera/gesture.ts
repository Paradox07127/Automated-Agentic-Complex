// What the user does to her with the pointer alone (`camera_gesture`), and 调整镜头's camera mode: her camera, saved to config.json at
// the end, and in 全身 her size and her standing line, which the placer keeps.
import { failureReason } from '../../common/agentd.ts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import type { CameraValue } from '../../../../../protocol/ui-bridge/desktop.mts';
import { CameraMode, savedCamera, ZOOM } from '../../common/camera-model.ts';
import { configStore } from '../config-store.ts';
import type { CameraGesture, HostLink } from '../renderer/link.ts';
import { shellPlatform } from '../platform/index.ts';
import { sendLiveRender } from '../renderer/saved.ts';
import { ResizeMode } from '../../common/avatar-resize.ts';
import type { AvatarPlacer } from '../placement/controller.ts';
import type { CameraOverlayWindow } from './overlay.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export interface CameraPorts {
  link: Pick<HostLink, 'lastPipeline' | 'connected' | 'sendCameraLive' | 'sendSetRender'>;
  configPath: string;
  /** Merges `values` into config.json as a settings save does; throws when it is not written. */
  save(values: Record<string, string | number | boolean>): void;
  /** Tells open settings pages which config.json keys changed. */
  settingsChanged?(keys: string[]): void;
  restartAvatar(): void;
  /** Her figure's box in C3 global points; null without one. */
  figure(): Box | null;
  standing(): Pick<AvatarPlacer, 'resizeStart' | 'resizePreview' | 'resizeGround' | 'resizeCommit'>;
  /** Makes 调整镜头's window on the camera its values go to; null while there is none. */
  overlay: ((camera: AvatarCamera) => Pick<CameraOverlayWindow, 'open' | 'begin'>) | null;
  notice(text: string, receipt?: boolean): void;
  log(line: string): void;
}

export class AvatarCamera {
  private readonly ports: CameraPorts;
  private readonly settings: () => Record<string, unknown> | null;
  private readonly overlay: Pick<CameraOverlayWindow, 'open' | 'begin'> | null;
  private active: CameraMode | null = null;
  /** Her size and line in the open gesture; null until it changes one of them. */
  private resize: ResizeMode | null = null;
  /** A reconnect to the same renderer can still show the last live sample. */
  private restoreOnConnect = false;

  constructor(ports: CameraPorts, settings: () => Record<string, unknown> | null) {
    this.ports = ports;
    this.settings = settings;
    this.overlay = ports.overlay?.(this) ?? null;
  }

  private initial() {
    const settings = this.settings();
    if (settings) return savedCamera(settings, shellPlatform());
    this.ports.notice(failureReason('config_unreadable'));
    return null;
  }

  begin(): boolean {
    const { link } = this.ports, visual = this.ports.figure();
    if (!link.connected || this.overlay === null || visual === null) return false;
    // A dance has its own camera, which the pointer turns on her: this one would only show after it.
    if (link.lastPipeline?.render.camera?.stage) {
      this.ports.notice(i18n.t('appMain:desktop.danceCamera', { key: shellPlatform() === 'mac' ? '⌘' : 'Alt' }), true);
      return false;
    }
    const initial = this.initial();
    if (!initial) return false;
    this.interrupt();
    const zoom = (link.lastPipeline?.render as { camera?: { closeup_zoom?: unknown } } | undefined)?.camera?.closeup_zoom;
    this.overlay.begin(visual, initial.value, typeof zoom === 'number' && zoom >= ZOOM[0] && zoom <= ZOOM[1] ? zoom : null, initial.framing);
    return true;
  }

  interrupt(): void {
    this.active?.cancel();
    this.resize = null;
    if (this.restoreOnConnect && this.ports.link.connected) this.cancelled();
  }

  gesture(g: CameraGesture): void {
    if (this.overlay?.open) return;
    if (g.phase === 'began') {
      this.interrupt();
      const initial = this.initial();
      if (!initial) return;
      this.active = new CameraMode(initial.value, null, {
        onChange: (v) => this.live(v),
        onCommit: (values) => this.commit(values),
        onCancel: () => this.cancelled(),
        onFinish: () => { this.active = null; },
      }, initial.framing);
    }
    const edit = this.active;
    if (!edit) return;
    edit.gesture(g.dx, g.dy, g.zoom);
    if (g.size !== 1 || g.rise !== 0) this.stand(edit, g.size, g.rise);
    if (g.phase !== 'ended') return;
    if (this.resize) {
      this.resize.set(Math.round(this.resize.scale * 100) / 100);
      this.resize.setGround(Math.round(this.resize.ground));
      this.resize.done();
    }
    try {
      edit.commit();
    } catch (e) {
      if (!(e instanceof BridgeFailure)) throw e;
      edit.cancel();
      this.ports.notice(failureReason(e.code));
    }
  }

  /** 半身 has its own size and height among its camera's values. */
  private stand(edit: CameraMode, size: number, rise: number): void {
    const standing = this.ports.standing(), start = standing.resizeStart();
    if (!start) return;
    if (edit.framing === 'bust') {
      edit.set({ size: edit.value.size! * size, rise: edit.value.rise! + rise / start.height });
      return;
    }
    this.resize ??= new ResizeMode(start.frame, start.scale, start.ground, start.height, {
      onScaleChange: (scale) => standing.resizePreview(scale),
      onGroundChange: (ground) => standing.resizeGround(ground),
      onCommit: (scale, _frame, ground) => standing.resizeCommit(scale, ground),
      onFinish: () => { this.resize = null; },
    });
    this.resize.set(this.resize.scale * size);
    this.resize.setGround(this.resize.ground + rise);
  }

  /** Camera mode's live value. */
  live(v: CameraValue): void {
    const { yaw, pitch, zoom, distance, fov, head, size, rise, cover } = v;
    this.ports.link.sendCameraLive(yaw, pitch, zoom, distance !== undefined && fov !== undefined ? { distance, fov, head, size, rise, cover } : undefined);
  }

  /** Never turn an unreadable file into a render update with default values. */
  cancelled(): void {
    const settings = this.settings() ?? configStore.peek(this.ports.configPath);
    if (settings) this.sendSaved([], settings);
  }

  commit(values: Record<string, number | boolean>): void {
    const old = this.settings();
    if (!old) throw new BridgeFailure('config_unreadable', 'config.json');
    const changes = Object.fromEntries(Object.entries(values).filter(([key, value]) => old[key] !== value));
    const keys = Object.keys(changes);
    try {
      if (keys.length) this.ports.save(changes);
    } catch (e) {
      this.ports.log(`camera: config.json not written: ${errorText(e)}`);
      throw new BridgeFailure((e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk_full' : 'write_failed', 'config.json');
    }
    if (keys.length > 0) this.ports.settingsChanged?.(keys.toSorted());
    // Live samples moved her even when the save changed nothing.
    this.sendSaved(keys, { ...old, ...changes });
  }

  private sendSaved(keys: string[], settings: Record<string, unknown>): void {
    this.restoreOnConnect = !this.ports.link.connected;
    if (this.restoreOnConnect) return;
    sendLiveRender(this.ports.link, settings, keys, () => this.ports.restartAvatar(), (line) => this.ports.log(`camera ${line}`));
  }
}
