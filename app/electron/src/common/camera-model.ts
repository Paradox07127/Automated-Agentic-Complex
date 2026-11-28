// The camera as config.json keeps it, as a gesture moves it and as 调整镜头's camera mode edits it, and the
// `set_render` groups of the saved settings.

import { current, ROWS, type SettingValue, settingValues } from './settings.ts';

export interface CameraValue { yaw: number; pitch: number; zoom: number }

/** A slider row's [min, max]. */
function sliderRange(key: string): [number, number] {
  const c = ROWS.find((r) => r.item.key === key)?.item.control;
  if (c?.kind !== 'slider') throw new Error(`${key} is not a slider row`);
  return [c.min, c.max];
}

const YAW = sliderRange('render_camera_yaw');
const PITCH = sliderRange('render_camera_pitch');
export const ZOOM = sliderRange('render_camera_zoom');
/** Degrees of yaw and pitch per point dragged. */
const DEGREES_PER_POINT = 0.4;
export const CAMERA_KEYS = ['render_camera_yaw', 'render_camera_pitch', 'render_camera_zoom'] as const;

const clamp = (x: number, [low, high]: [number, number]) => Math.min(Math.max(x, low), high);
/** Halves away from zero. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
const toHalf = (x: number) => round(x * 2) / 2;

export const clampCamera = (v: CameraValue): CameraValue => ({ yaw: clamp(v.yaw, YAW), pitch: clamp(v.pitch, PITCH), zoom: clamp(v.zoom, ZOOM) });

/** `v` after one C3 `camera_gesture` event: `dx`, `dy` in screen points, right and down positive; `zoom`
 *  multiplies the zoom. Clamped. */
export function gestured(v: CameraValue, dx: number, dy: number, zoom: number): CameraValue {
  return clampCamera({ yaw: v.yaw + dx * DEGREES_PER_POINT, pitch: v.pitch - dy * DEGREES_PER_POINT, zoom: v.zoom * zoom });
}

/** Yaw and pitch to 0.5°, as 完成 stores them. */
export const committed = (v: CameraValue): CameraValue => clampCamera({ yaw: toHalf(v.yaw), pitch: toHalf(v.pitch), zoom: v.zoom });

/** The config.json values. */
export const cameraSettings = (v: CameraValue): Record<string, number> =>
  ({ render_camera_yaw: v.yaw, render_camera_pitch: v.pitch, render_camera_zoom: v.zoom });

/** Zoom grows by `exp(k · deltaY)` per scroll. */
const ZOOM_PER_SCROLL_POINT = 0.01;
/** Zoom grows by `1 + gain · magnification` per pinch event. */
const MAGNIFY_GAIN = 1;

export type CameraPhase = 'editing' | 'committed' | 'cancelled';

export interface CameraModeCallbacks {
  /** Every live value while editing. */
  onChange(v: CameraValue): void;
  /** The final value, yaw and pitch to 0.5°, once, on 完成 or Return. */
  onCommit(v: CameraValue): void;
  /** The entry value, once, on a cancel after something was sent live. */
  onCancel(v: CameraValue): void;
  /** After a commit or a cancel. */
  onFinish(): void;
}

/** Camera mode: a drag turns her, scroll and pinch zoom, 全身 / 近景 / 复位 / 完成. */
export class CameraMode {
  readonly initial: CameraValue;
  /** The host's close-up zoom, clamped; null until it reports one. */
  readonly closeupZoom: number | null;
  value: CameraValue;
  dragging = false;
  phase: CameraPhase = 'editing';
  private moved = false;
  private readonly c: CameraModeCallbacks;

  constructor(value: CameraValue, closeupZoom: number | null, callbacks: CameraModeCallbacks) {
    this.initial = this.value = clampCamera(value);
    this.closeupZoom = closeupZoom === null ? null : clamp(closeupZoom, ZOOM);
    this.c = callbacks;
  }

  get closeupEnabled(): boolean { return this.closeupZoom !== null && this.phase === 'editing'; }

  /** `dx`, `dy`: pointer movement since the last call, in points (y up). */
  drag(dx: number, dy: number): void {
    if (this.phase !== 'editing') return;
    this.dragging = true;
    this.apply(gestured(this.value, dx, -dy, 1));
  }

  endDrag(): void { this.dragging = false; }

  /** `deltaY` in points; positive zooms in. */
  scroll(deltaY: number): void { this.setZoom(this.value.zoom * Math.exp(deltaY * ZOOM_PER_SCROLL_POINT)); }

  /** `magnification` as `NSEvent.magnification` reports it. */
  magnify(magnification: number): void { this.setZoom(this.value.zoom * Math.max(1 + magnification * MAGNIFY_GAIN, 0)); }

  /** 全身. */
  fullBody(): void { this.setZoom(1); }

  /** 近景: nothing before the host reports a close-up zoom. */
  closeup(): void { if (this.closeupZoom !== null) this.setZoom(this.closeupZoom); }

  /** 复位. */
  reset(): void { if (this.phase === 'editing') this.apply({ yaw: 0, pitch: 0, zoom: 1 }); }

  /** Esc or a click outside: back to the entry value, no commit. */
  cancel(): void {
    if (this.phase !== 'editing') return;
    this.dragging = false;
    this.value = this.initial;
    this.phase = 'cancelled';
    if (this.moved) this.c.onCancel(this.initial);
    this.c.onFinish();
  }

  /** 完成 or Return. */
  commit(): void {
    if (this.phase !== 'editing') return;
    this.dragging = false;
    this.value = committed(this.value);
    this.phase = 'committed';
    this.c.onCommit(this.value);
    this.c.onFinish();
  }

  private setZoom(zoom: number): void {
    if (this.phase === 'editing') this.apply({ ...this.value, zoom });
  }

  private apply(next: CameraValue): void {
    const v = clampCamera(next), old = this.value;
    if (v.yaw === old.yaw && v.pitch === old.pitch && v.zoom === old.zoom) return;
    this.value = v;
    this.moved = true;
    this.c.onChange(v);
  }
}

/** The receiving area is her visual box grown by this. */
const AREA_OUTSET = 24;

/** The receiving area in the top-left space of a page covering `visible`; both rects y up. */
export function cameraArea(visual: { x: number; y: number; w: number; h: number }, visible: { x: number; y: number; w: number; h: number }):
  { x: number; y: number; width: number; height: number } {
  const x = visual.x - AREA_OUTSET, top = visual.y + visual.h + AREA_OUTSET;
  return { x: x - visible.x, y: visible.y + visible.h - top, width: visual.w + 2 * AREA_OUTSET, height: visual.h + 2 * AREA_OUTSET };
}

/** config.json's values as `current` resolves them, with yaw and pitch first taken to the nearest 0.5. */
function resolved(s: Record<string, unknown>): Record<string, SettingValue> {
  const half = (x: unknown) => (typeof x === 'number' ? toHalf(x) : x);
  return current(settingValues({ ...s, render_camera_yaw: half(s.render_camera_yaw), render_camera_pitch: half(s.render_camera_pitch) }), null).values;
}

const cameraOf = (v: Record<string, SettingValue>): CameraValue =>
  ({ yaw: v.render_camera_yaw as number, pitch: v.render_camera_pitch as number, zoom: v.render_camera_zoom as number });

/** The camera config.json holds. */
export const savedCamera = (s: Record<string, unknown>): CameraValue => cameraOf(resolved(s));

/** The `set_render` groups with the values the renderer's launch arguments take from the same settings;
 *  HostLink.sendSetRender drops what the avatar does not list. */
export function liveRenderPayload(s: Record<string, unknown>): Record<string, unknown> {
  const v = resolved(s);
  const camera = cameraOf(v);
  return {
    camera: { mode: v.render_camera_mode, yaw: camera.yaw, pitch: camera.pitch, zoom: camera.zoom, sway: v.render_camera_sway,
      track: v.render_camera_track, framing: v.stay_mode === 'bust' ? 'bust' : 'full' },
    light: { yaw: Number(v.render_light_yaw), pitch: Number(v.render_light_pitch), strength: Number(v.render_light_strength) },
    outline: v.render_outline,
    facing: v.render_facing_mode,
    grounding: { mode: v.render_ground_shadow },
    ambient: { mode: v.render_ambient, light_wrap: v.render_light_wrap },
    dof: { mode: v.render_dof },
  };
}
