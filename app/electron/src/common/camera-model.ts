// Her camera: config.json's keys, 调整全身 / 调整半身's camera mode, and the `set_render` groups of the saved settings.
import type { CameraValue } from '../../../../protocol/ui-bridge/desktop.mts';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import type { C2a } from './c3.generated.ts';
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
const FIELDS = { full: Object.keys(KEYS.full), bust: Object.keys(KEYS.bust) } as Record<Framing, Field[]>;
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
/** Ties up. */
const toHalf = (x: number) => Math.round(x * 2) / 2;

/** `framing`'s fields only, each in its row's range; one left out is the row's default. */
function clampCamera(v: CameraValue, framing: Framing): CameraValue {
  const values: Partial<Record<Field, number | boolean>> = {};
  for (const f of FIELDS[framing]) {
    const x = v[f] ?? DEFAULTS[framing][f], range = RANGES[framing][f];
    values[f] = range ? clamp(x as number, range) : x;
  }
  return values as CameraValue;
}

/** `v` zoomed in by `factor`: 全身's zoom times it, 半身's distance divided by it. */
function zoomed(v: CameraValue, factor: number, framing: Framing): CameraValue {
  return framing === 'bust' ? { ...v, distance: (v.distance ?? DEFAULTS.bust.distance!) / factor }
    : { ...v, zoom: (v.zoom ?? DEFAULTS.full.zoom!) * factor };
}

/** Zoom grows by `exp(k · deltaY)` per scroll. */
const ZOOM_PER_SCROLL_POINT = 0.01;

interface CameraModeCallbacks {
  onChange(v: CameraValue): void;
  /** Throw to keep the edit open for another 完成. */
  onCommit(values: Record<string, number | boolean>): void;
  /** A cancel after something was sent live. */
  onCancel(): void;
  onFinish(): void;
}

/** The panel's or a gesture's edit of `framing`'s camera, until `onFinish`. */
export class CameraMode {
  readonly framing: Framing;
  /** The host's close-up zoom; null until it reports one, and in bust. */
  readonly closeupZoom: number | null;
  value: CameraValue;
  dragging = false;
  /** Keep explicit changes back to the initial value, but leave other settings alone even on retry. */
  private readonly edited = new Set<Field>();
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
    this.gesture(dx, -dy, 1);
  }

  endDrag(): void { this.dragging = false; }

  /** C3 screen points, right and down positive. */
  gesture(dx: number, dy: number, zoom: number): void {
    const v = this.value;
    this.apply(zoomed({ ...v, yaw: v.yaw + dx * DEGREES_PER_POINT, pitch: v.pitch - dy * DEGREES_PER_POINT }, zoom, this.framing));
  }

  /** `deltaY` in points; positive zooms in. */
  scroll(deltaY: number): void { this.zoomBy(Math.exp(deltaY * ZOOM_PER_SCROLL_POINT)); }

  /** `magnification` as `NSEvent.magnification` reports it. */
  magnify(magnification: number): void { this.zoomBy(Math.max(1 + magnification, 0)); }

  /** The panel's rows and view cube: each given field of this framing, kept in its row's range; the others are ignored. */
  set(fields: Partial<CameraValue>): void {
    const own = FIELDS[this.framing].filter((f) => fields[f] !== undefined);
    this.apply({ ...this.value, ...Object.fromEntries(own.map((f) => [f, fields[f]])) });
  }

  fullBody(): void { this.setZoom(1); }

  /** 近景: nothing before the host reports a close-up zoom. */
  closeup(): void { if (this.closeupZoom !== null) this.setZoom(this.closeupZoom); }

  /** 复位: the rows' defaults. */
  reset(): void { this.apply(DEFAULTS[this.framing]); }

  cancel(): void {
    if (this.edited.size) this.c.onCancel();
    this.c.onFinish();
  }

  commit(): void {
    const v = this.value, keys = KEYS[this.framing];
    const final = clampCamera({ ...v, yaw: toHalf(v.yaw), pitch: toHalf(v.pitch) }, this.framing);
    this.c.onCommit(Object.fromEntries([...this.edited].map((f) => [keys[f]!, final[f]!])));
    this.c.onFinish();
  }

  private setZoom(zoom: number): void { this.apply({ ...this.value, zoom }); }

  private zoomBy(factor: number): void { this.apply(zoomed(this.value, factor, this.framing)); }

  private apply(next: CameraValue): void {
    const v = clampCamera(next, this.framing), old = this.value;
    const fields = FIELDS[this.framing].filter((f) => v[f] !== old[f]);
    if (!fields.length) return;
    for (const f of fields) this.edited.add(f);
    this.value = v;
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
export function renderSettings(s: Record<string, unknown>, platform: ShellPlatform): Record<string, SettingValue> {
  const half = (x: unknown) => (typeof x === 'number' ? toHalf(x) : x);
  const halves = Object.fromEntries(Object.values(KEYS).flatMap((k) => [k.yaw!, k.pitch!]).map((key) => [key, half(s[key])]));
  return current(settingValues({ ...s, ...halves }), null, platform).values;
}

const framingIn = (v: Record<string, SettingValue>): Framing => (v.framing === 'bust' ? 'bust' : 'full');

const cameraOf = (v: Record<string, SettingValue>, framing: Framing): CameraValue =>
  Object.fromEntries(Object.entries(KEYS[framing]).map(([field, key]) => [field, v[key]])) as unknown as CameraValue;

/** The framing config.json holds and its camera. */
export function savedCamera(s: Record<string, unknown>, platform: ShellPlatform): { value: CameraValue; framing: Framing } {
  const v = renderSettings(s, platform), framing = framingIn(v);
  return { value: cameraOf(v, framing), framing };
}

export type PictureEffects = NonNullable<C2a['set_render']['effects']>;
/** Her picture effects over the game's look, which 1 and true are. */
export const pictureEffects = (v: Record<string, SettingValue>): PictureEffects => ({ outline: v.render_line, outline_width: v.render_line_width,
  highlight: v.render_highlight, eye_highlight: v.render_eye_highlight, rim: v.render_rim, rim_shadows: v.render_rim_shadows, foot_shade: v.render_foot_shade, shade_color: v.render_shade_color, shade_brightness: v.render_shade_brightness, grading: v.render_grading,
  emission: v.render_emission, bloom: v.render_bloom_strength, material_effects: v.render_material_effects, face_shadows: v.render_face_shadows, extra_lights: v.render_extra_lights, self_shadow: v.render_self_shadow }) as PictureEffects;

export function previewLook(v: Record<string, SettingValue>): Record<string, unknown> {
  return {
    build: { ssaa: v.render_aa === 'ssaa' ? 2 : 1, temporal_aa: v.render_aa === 'taa', shadow_resolution: Number(v.render_shadow),
      texture_anisotropy: Number(v.render_texture_filter), render_scale: Math.round(Number(v.render_scale) * 100), auto_scale: v.render_auto_scale,
      mesh_level: Number(v.render_model_detail), texture_limit: v.render_texture_limit === 'auto' ? -1 : Number(v.render_texture_limit), bloom: v.render_bloom,
      character_particles: v.render_particles, secondary_motion: v.render_secondary_motion },
    effects: pictureEffects(v),
    sharpen: v.render_sharpen,
    light: { yaw: v.render_light_yaw, pitch: v.render_light_pitch, strength: v.render_light_strength, outfield: v.render_outfield_light, clock: v.render_outfield_clock },
    filter: v.render_photo_filter,
    outline: v.render_outline,
    grounding: { mode: v.render_ground_shadow },
    cloth: { enhanced: v.render_imported_physics, lightness: v.render_cloth_lightness, swing: v.render_mmd_swing, wind: v.render_cloth_wind },
    face_life: v.render_face_life,
  };
}

/** Keep the bust's box even in full body for a later switch. */
export function launchLook(v: Record<string, SettingValue>): Record<string, unknown> {
  const framing = framingIn(v);
  return {
    ...previewLook(v),
    camera: { ...cameraOf(v, framing), sway: v.render_camera_sway, track: v.render_camera_track, framing,
      head: v.bust_head, size: v.bust_size, rise: v.bust_rise, cover: v.bust_cover_taskbar, edge: v.bust_edge,
      window: v.bust_window, scene: v.bust_window_scene, depth: v.bust_window_depth, turn: v.bust_window_turn, body: v.bust_window_body, reach: v.bust_window_reach, hand: v.bust_window_hand },
    facing: v.render_facing_mode,
    desktop_depth: v.desktop_depth,
    steps: { gain: v.step_sounds ? v.step_sounds_volume : 0, ground: v.step_sounds_ground },
    music: { gain: v.dance_volume },
    weather: v.render_weather,
  };
}

/** launchLook without what only a new renderer takes. */
export function liveRenderPayload(s: Record<string, unknown>, platform: ShellPlatform): Record<string, unknown> {
  const { build: _, ...live } = launchLook(renderSettings(s, platform));
  return live;
}
