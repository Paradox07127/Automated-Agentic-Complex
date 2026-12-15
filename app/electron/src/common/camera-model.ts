// The camera as config.json keeps it, as a gesture moves it and as 调整镜头's camera mode edits it, and the
// `set_render` groups of the saved settings.

import { current, ROWS, type SettingValue, settingValues } from './settings.ts';

/** config.json `framing`: each has its own camera. */
export type Framing = 'full' | 'bust';

/** `zoom` is 全身's only; 半身's only: `distance` in metres, `fov` in vertical degrees, `head` her head's height in her box as a
 *  share of it, `size` her box's size over 全身's, `rise` its bottom above her screen's as a share of the screen's height. */
export interface CameraValue { yaw: number; pitch: number; zoom?: number; distance?: number; fov?: number; head?: number; size?: number; rise?: number }

type Field = keyof CameraValue;

/** Each framing's config.json keys. */
const KEYS: Record<Framing, Partial<Record<Field, string>>> = {
  full: { yaw: 'render_camera_yaw', pitch: 'render_camera_pitch', zoom: 'render_camera_zoom' },
  bust: { yaw: 'bust_camera_yaw', pitch: 'bust_camera_pitch', distance: 'bust_camera_distance', fov: 'bust_camera_fov', head: 'bust_head',
    size: 'bust_size', rise: 'bust_rise' },
};

/** A slider row's [min, max] and default. */
function sliderRow(key: string): { range: [number, number]; value: number } {
  const c = ROWS.find((r) => r.item.key === key)?.item.control;
  if (c?.kind !== 'slider') throw new Error(`${key} is not a slider row`);
  return { range: [c.min, c.max], value: c.value };
}

/** Each field of `framing`'s camera as `pick` takes it from its row. */
const byField = <T>(framing: Framing, pick: (row: ReturnType<typeof sliderRow>) => T) =>
  Object.fromEntries(Object.entries(KEYS[framing]).map(([field, key]) => [field, pick(sliderRow(key))]));
const RANGES = { full: byField('full', (r) => r.range), bust: byField('bust', (r) => r.range) } as Record<Framing, Record<Field, [number, number]>>;
const DEFAULTS = { full: byField('full', (r) => r.value), bust: byField('bust', (r) => r.value) } as unknown as Record<Framing, CameraValue>;
export const ZOOM = RANGES.full.zoom;
/** Degrees of yaw and pitch per point dragged. */
const DEGREES_PER_POINT = 0.4;
/** The config.json keys of `framing`'s camera. */
export const cameraKeys = (framing: Framing): string[] => Object.values(KEYS[framing]);

const clamp = (x: number, [low, high]: [number, number]) => Math.min(Math.max(x, low), high);
/** Halves away from zero. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
const toHalf = (x: number) => round(x * 2) / 2;

/** `framing`'s fields only, each in its row's range; one left out is the row's default. */
export function clampCamera(v: CameraValue, framing: Framing = 'full'): CameraValue {
  const fields = Object.keys(KEYS[framing]) as Field[];
  return Object.fromEntries(fields.map((f) => [f, clamp(v[f] ?? DEFAULTS[framing][f]!, RANGES[framing][f])])) as unknown as CameraValue;
}

/** `v` zoomed in by `factor`: 全身's zoom times it, 半身's distance divided by it. */
function zoomed(v: CameraValue, factor: number, framing: Framing): CameraValue {
  return framing === 'bust' ? { ...v, distance: (v.distance ?? DEFAULTS.bust.distance!) / factor }
    : { ...v, zoom: (v.zoom ?? DEFAULTS.full.zoom!) * factor };
}

/** `v` after one C3 `camera_gesture` event: `dx`, `dy` in screen points, right and down positive; `zoom`
 *  zooms in by that factor. Clamped. */
export function gestured(v: CameraValue, dx: number, dy: number, zoom: number, framing: Framing = 'full'): CameraValue {
  return clampCamera(zoomed({ ...v, yaw: v.yaw + dx * DEGREES_PER_POINT, pitch: v.pitch - dy * DEGREES_PER_POINT }, zoom, framing), framing);
}

/** Yaw and pitch to 0.5°, as 完成 stores them. */
export const committed = (v: CameraValue, framing: Framing = 'full'): CameraValue =>
  clampCamera({ ...v, yaw: toHalf(v.yaw), pitch: toHalf(v.pitch) }, framing);

/** The config.json values of `framing`'s camera. */
export const cameraSettings = (v: CameraValue, framing: Framing = 'full'): Record<string, number> =>
  Object.fromEntries(Object.entries(KEYS[framing]).flatMap(([field, key]) => {
    const x = v[field as Field];
    return x === undefined ? [] : [[key, x]];
  }));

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

/** Camera mode: a drag turns her, scroll and pinch zoom, the panel sets fields, 全身 / 近景 / 复位 / 完成; bust has no 全身 or 近景. */
export class CameraMode {
  readonly framing: Framing;
  readonly initial: CameraValue;
  /** The host's close-up zoom, clamped; null until it reports one, and in bust. */
  readonly closeupZoom: number | null;
  value: CameraValue;
  dragging = false;
  phase: CameraPhase = 'editing';
  private moved = false;
  private readonly c: CameraModeCallbacks;

  constructor(value: CameraValue, closeupZoom: number | null, callbacks: CameraModeCallbacks, framing: Framing = 'full') {
    this.framing = framing;
    this.initial = this.value = clampCamera(value, framing);
    this.closeupZoom = closeupZoom === null || framing === 'bust' ? null : clamp(closeupZoom, ZOOM);
    this.c = callbacks;
  }

  get closeupEnabled(): boolean { return this.closeupZoom !== null && this.phase === 'editing'; }

  /** `dx`, `dy`: pointer movement since the last call, in points (y up). */
  drag(dx: number, dy: number): void {
    if (this.phase !== 'editing') return;
    this.dragging = true;
    this.apply(gestured(this.value, dx, -dy, 1, this.framing));
  }

  endDrag(): void { this.dragging = false; }

  /** `deltaY` in points; positive zooms in. */
  scroll(deltaY: number): void { this.zoomBy(Math.exp(deltaY * ZOOM_PER_SCROLL_POINT)); }

  /** `magnification` as `NSEvent.magnification` reports it. */
  magnify(magnification: number): void { this.zoomBy(Math.max(1 + magnification * MAGNIFY_GAIN, 0)); }

  /** The panel's rows and view cube: each given field of this framing, kept in its row's range; the others are ignored. */
  set(fields: Partial<CameraValue>): void {
    if (this.phase !== 'editing') return;
    const own = (Object.keys(KEYS[this.framing]) as Field[]).filter((f) => fields[f] !== undefined);
    this.apply({ ...this.value, ...Object.fromEntries(own.map((f) => [f, fields[f]])) });
  }

  /** 全身. */
  fullBody(): void { this.setZoom(1); }

  /** 近景: nothing before the host reports a close-up zoom. */
  closeup(): void { if (this.closeupZoom !== null) this.setZoom(this.closeupZoom); }

  /** 复位: the rows' defaults. */
  reset(): void { if (this.phase === 'editing') this.apply(DEFAULTS[this.framing]); }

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
    this.value = committed(this.value, this.framing);
    this.phase = 'committed';
    this.c.onCommit(this.value);
    this.c.onFinish();
  }

  private setZoom(zoom: number): void {
    if (this.phase === 'editing') this.apply({ ...this.value, zoom });
  }

  private zoomBy(factor: number): void {
    if (this.phase === 'editing') this.apply(zoomed(this.value, factor, this.framing));
  }

  private apply(next: CameraValue): void {
    const v = clampCamera(next, this.framing), old = this.value;
    if ((Object.keys(KEYS[this.framing]) as Field[]).every((f) => v[f] === old[f])) return;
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

/** config.json's values as `current` resolves them, with yaw and pitch first taken to the nearest 0.5, ties up as renderArguments. */
function resolved(s: Record<string, unknown>): Record<string, SettingValue> {
  const half = (x: unknown) => (typeof x === 'number' ? Math.round(x * 2) / 2 : x);
  const halves = Object.fromEntries(Object.values(KEYS).flatMap((k) => [k.yaw!, k.pitch!]).map((key) => [key, half(s[key])]));
  return current(settingValues({ ...s, ...halves }), null).values;
}

const framingIn = (v: Record<string, SettingValue>): Framing => (v.framing === 'bust' ? 'bust' : 'full');

const cameraOf = (v: Record<string, SettingValue>, framing: Framing): CameraValue =>
  Object.fromEntries(Object.entries(KEYS[framing]).map(([field, key]) => [field, v[key]])) as unknown as CameraValue;

/** The framing config.json holds. */
export const savedFraming = (s: Record<string, unknown>): Framing => framingIn(resolved(s));

/** The camera config.json holds for its framing. */
export function savedCamera(s: Record<string, unknown>): CameraValue {
  const v = resolved(s);
  return cameraOf(v, framingIn(v));
}

/** 半身's box as config.json holds it, which no launch argument carries: sent at each hello. */
export function bustBoxPayload(s: Record<string, unknown>): Record<string, unknown> {
  const v = resolved(s);
  return { camera: { head: v.bust_head, size: v.bust_size, rise: v.bust_rise, edge: v.bust_edge } };
}

const stationsOf = (v: Record<string, SettingValue>) => ({ motion: v.scene_camera_motion, amount: Number(v.scene_camera_motion_amount),
  speed: Number(v.scene_camera_motion_speed), follow: Number(v.scene_camera_follow) });

/** The room scene's camera motion as config.json holds it, which no launch argument carries: sent at each hello. */
export function stationsPayload(s: Record<string, unknown>): Record<string, unknown> {
  return { stations: stationsOf(resolved(s)) };
}

/** The `set_render` groups with the values the renderer's launch arguments take from the same settings, and the room
 *  scene's camera motion; HostLink.sendSetRender drops what the avatar does not list. */
export function liveRenderPayload(s: Record<string, unknown>): Record<string, unknown> {
  const v = resolved(s), framing = framingIn(v);
  return {
    stations: stationsOf(v),
    camera: { ...cameraOf(v, framing), sway: v.render_camera_sway, track: v.render_camera_track, framing, ...(framing === 'bust' && { edge: v.bust_edge }) },
    light: { yaw: Number(v.render_light_yaw), pitch: Number(v.render_light_pitch), strength: Number(v.render_light_strength) },
    outline: v.render_outline,
    facing: v.render_facing_mode,
    grounding: { mode: v.render_ground_shadow },
    dof: { mode: v.render_dof },
  };
}
