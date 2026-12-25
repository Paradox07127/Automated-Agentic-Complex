// Her camera: config.json's keys, 调整镜头's camera mode, and the `set_render` groups of the saved settings.
import type { CameraValue } from '../../../../protocol/ui-bridge/desktop.mts';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { current, type SettingValue, settingValues } from './settings.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** config.json `framing`: each has its own camera. */
export type Framing = 'full' | 'bust';

type Field = keyof CameraValue;

const KEYS: Record<Framing, Partial<Record<Field, string>>> = {
  full: { yaw: 'render_camera_yaw', pitch: 'render_camera_pitch', zoom: 'render_camera_zoom' },
  bust: { yaw: 'bust_camera_yaw', pitch: 'bust_camera_pitch', distance: 'bust_camera_distance', fov: 'bust_camera_fov', head: 'bust_head',
    size: 'bust_size', rise: 'bust_rise', cover: 'bust_cover_taskbar' },
};
function control(key: string) {
  const c = SETTINGS.find((s) => s.key === key);
  if (c?.kind !== 'slider' && c?.kind !== 'toggle') throw new Error(`${key} is neither a slider nor a switch row`);
  return c;
}

const byField = (pick: (c: ReturnType<typeof control>) => unknown) => Object.fromEntries(Object.entries(KEYS).map(([framing, keys]) =>
  [framing, Object.fromEntries(Object.entries(keys).map(([field, key]) => [field, pick(control(key))]))]));
/** A switch has null. */
const RANGES = byField((c) => c.kind === 'slider' ? [c.min, c.max] : null) as Record<Framing, Record<Field, [number, number] | null>>;
const DEFAULTS = byField((c) => c.default) as unknown as Record<Framing, CameraValue>;
export const ZOOM = RANGES.full.zoom!;
/** Degrees of yaw and pitch per point dragged. */
const DEGREES_PER_POINT = 0.4;

const clamp = (x: number, [low, high]: [number, number]) => Math.min(Math.max(x, low), high);
/** Halves away from zero. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
const toHalf = (x: number) => round(x * 2) / 2;

/** `framing`'s fields only, each in its row's range; one left out is the row's default. */
function clampCamera(v: CameraValue, framing: Framing): CameraValue {
  const fields = Object.keys(KEYS[framing]) as Field[];
  return Object.fromEntries(fields.map((f) => {
    const x = v[f] ?? DEFAULTS[framing][f], range = RANGES[framing][f];
    return [f, range ? clamp(x as number, range) : x];
  })) as unknown as CameraValue;
}

/** `v` zoomed in by `factor`: 全身's zoom times it, 半身's distance divided by it. */
function zoomed(v: CameraValue, factor: number, framing: Framing): CameraValue {
  return framing === 'bust' ? { ...v, distance: (v.distance ?? DEFAULTS.bust.distance!) / factor }
    : { ...v, zoom: (v.zoom ?? DEFAULTS.full.zoom!) * factor };
}

/** `v` after one C3 `camera_gesture` event: `dx`, `dy` in screen points, right and down positive; `zoom`
 *  zooms in by that factor. Clamped. */
export function gestured(v: CameraValue, dx: number, dy: number, zoom: number, framing: Framing): CameraValue {
  return clampCamera(zoomed({ ...v, yaw: v.yaw + dx * DEGREES_PER_POINT, pitch: v.pitch - dy * DEGREES_PER_POINT }, zoom, framing), framing);
}

/** Yaw and pitch to 0.5°, as 完成 stores them. */
export const committed = (v: CameraValue, framing: Framing): CameraValue =>
  clampCamera({ ...v, yaw: toHalf(v.yaw), pitch: toHalf(v.pitch) }, framing);

export const cameraSettings = (v: CameraValue, framing: Framing): Record<string, number | boolean> =>
  Object.fromEntries(Object.entries(KEYS[framing]).flatMap(([field, key]) => {
    const x = v[field as Field];
    return x === undefined ? [] : [[key, x]];
  }));

/** Zoom grows by `exp(k · deltaY)` per scroll. */
const ZOOM_PER_SCROLL_POINT = 0.01;

interface CameraModeCallbacks {
  onChange(v: CameraValue): void;
  /** The final value, yaw and pitch to 0.5°. */
  onCommit(v: CameraValue): void;
  /** A cancel after something was sent live. */
  onCancel(): void;
  onFinish(): void;
}

/** 调整镜头 on `framing`'s camera, until `onFinish`. */
export class CameraMode {
  readonly framing: Framing;
  /** The host's close-up zoom; null until it reports one, and in bust. */
  readonly closeupZoom: number | null;
  value: CameraValue;
  dragging = false;
  private moved = false;
  private readonly c: CameraModeCallbacks;

  constructor(value: CameraValue, closeupZoom: number | null, callbacks: CameraModeCallbacks, framing: Framing) {
    this.framing = framing;
    this.value = clampCamera(value, framing);
    this.closeupZoom = framing === 'bust' ? null : closeupZoom;
    this.c = callbacks;
  }

  /** `dx`, `dy`: pointer movement since the last call, in points (y up). */
  drag(dx: number, dy: number): void {
    this.dragging = true;
    this.apply(gestured(this.value, dx, -dy, 1, this.framing));
  }

  endDrag(): void { this.dragging = false; }

  /** `deltaY` in points; positive zooms in. */
  scroll(deltaY: number): void { this.zoomBy(Math.exp(deltaY * ZOOM_PER_SCROLL_POINT)); }

  /** `magnification` as `NSEvent.magnification` reports it. */
  magnify(magnification: number): void { this.zoomBy(Math.max(1 + magnification, 0)); }

  /** The panel's rows and view cube: each given field of this framing, kept in its row's range; the others are ignored. */
  set(fields: Partial<CameraValue>): void {
    const own = (Object.keys(KEYS[this.framing]) as Field[]).filter((f) => fields[f] !== undefined);
    this.apply({ ...this.value, ...Object.fromEntries(own.map((f) => [f, fields[f]])) });
  }

  fullBody(): void { this.setZoom(1); }

  /** 近景: nothing before the host reports a close-up zoom. */
  closeup(): void { if (this.closeupZoom !== null) this.setZoom(this.closeupZoom); }

  /** 复位: the rows' defaults. */
  reset(): void { this.apply(DEFAULTS[this.framing]); }

  /** Esc or a click outside: back to the entry value, no commit. */
  cancel(): void {
    if (this.moved) this.c.onCancel();
    this.c.onFinish();
  }

  commit(): void {
    this.c.onCommit(committed(this.value, this.framing));
    this.c.onFinish();
  }

  private setZoom(zoom: number): void { this.apply({ ...this.value, zoom }); }

  private zoomBy(factor: number): void { this.apply(zoomed(this.value, factor, this.framing)); }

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

/** config.json's values as `current` resolves them, with yaw and pitch first taken to the nearest 0.5, ties up. */
function resolved(s: Record<string, unknown>, platform: ShellPlatform): Record<string, SettingValue> {
  const half = (x: unknown) => (typeof x === 'number' ? Math.round(x * 2) / 2 : x);
  const halves = Object.fromEntries(Object.values(KEYS).flatMap((k) => [k.yaw!, k.pitch!]).map((key) => [key, half(s[key])]));
  return current(settingValues({ ...s, ...halves }), null, platform).values;
}

const framingIn = (v: Record<string, SettingValue>): Framing => (v.framing === 'bust' ? 'bust' : 'full');

const cameraOf = (v: Record<string, SettingValue>, framing: Framing): CameraValue =>
  Object.fromEntries(Object.entries(KEYS[framing]).map(([field, key]) => [field, v[key]])) as unknown as CameraValue;

/** The framing config.json holds and its camera. */
export function savedCamera(s: Record<string, unknown>, platform: ShellPlatform): { value: CameraValue; framing: Framing } {
  const v = resolved(s, platform), framing = framingIn(v);
  return { value: cameraOf(v, framing), framing };
}

/** What the character page's preview takes of her look, as `set_render` groups: what is built with her, and what falls on her. */
export function previewLook(s: Record<string, unknown>, platform: ShellPlatform): Record<string, unknown> {
  const v = resolved(s, platform);
  return {
    build: { ssaa: v.render_aa === 'ssaa' ? 2 : 1, temporal_aa: v.render_aa === 'taa', shadow_resolution: Number(v.render_shadow),
      texture_anisotropy: Number(v.render_texture_filter), render_scale: Math.round(Number(v.render_scale) * 100),
      model_detail: Number(v.render_model_detail), texture_limit: Number(v.render_texture_limit), bloom: v.render_bloom,
      character_particles: v.render_particles, self_shadow: v.render_self_shadow, extra_lights: v.render_extra_lights,
      secondary_motion: v.render_secondary_motion, sharpen: v.render_sharpen },
    light: { yaw: v.render_light_yaw, pitch: v.render_light_pitch, strength: v.render_light_strength },
    outline: v.render_outline,
    grounding: { mode: v.render_ground_shadow },
    cloth: { enhanced: v.render_imported_physics, lightness: v.render_cloth_lightness },
  };
}

/** Everything config.json says of how she is drawn, as `set_render` groups: a launch's look. 半身's box is in it in 全身 too. */
export function launchLook(s: Record<string, unknown>, platform: ShellPlatform): Record<string, unknown> {
  const v = resolved(s, platform), framing = framingIn(v);
  return {
    ...previewLook(s, platform),
    camera: { ...cameraOf(v, framing), sway: v.render_camera_sway, track: v.render_camera_track, framing,
      head: v.bust_head, size: v.bust_size, rise: v.bust_rise, cover: v.bust_cover_taskbar, edge: v.bust_edge,
      window: v.bust_window, scene: v.bust_window_scene, depth: v.bust_window_depth, turn: v.bust_window_turn, body: v.bust_window_body, reach: v.bust_window_reach, hand: v.bust_window_hand },
    facing: v.render_facing_mode,
    steps: { gain: v.step_sounds ? v.step_sounds_volume : 0, ground: v.step_sounds_ground },
    weather: v.render_weather,
  };
}

/** launchLook without what only a new renderer takes. */
export function liveRenderPayload(s: Record<string, unknown>, platform: ShellPlatform): Record<string, unknown> {
  const { build: _, ...live } = launchLook(s, platform);
  return live;
}
