// On the Companion side: where the avatar window or anchor goes, what is remembered per character and display, and
// the shapes of window-positions.json, placements.json and the placement keys of state.json. Every point and rect is in
// one global space with y up and `screens[0]` the main display (src/main/platform/screens.ts maps each platform onto it).
import { type Box, boxContains, boxGrow, boxIntersection, boxUnion } from './c3.ts';
import { isObject } from './json.ts';

export interface Point { x: number; y: number }
/** `x`, `y` is the bottom-left corner. */
export type Rect = Box;
/** A display; `id` is the one C3 `display_id` and the files use. */
export interface ScreenInfo { id: number; frame: Rect; visibleFrame: Rect }

export { boxContains, boxGrow, boxIntersection as intersection, boxUnion as union };

/** From the main screen's visible right and bottom edges to the default window. */
export const MARGIN = 24;

/** A C3 `placement`: the anchor, the scale and the display it is on. */
export interface AvatarPlacement { x: number; y: number; scale: number; displayId: number }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The placement's fields; `rejected` is the `why` handlePlacement logs. */
export function readPlacement(m: Record<string, unknown>): AvatarPlacement | { rejected: string } {
  const x = num(m.x), y = num(m.y), scale = num(m.scale), display = num(m.display_id);
  if (x === null || y === null || scale === null || display === null) return { rejected: 'missing_field' };
  return { x, y, scale, displayId: display };
}

/** The screen sharing the largest area with `frame`, the first of equals; null when it touches none. */
export function screenFor(frame: Rect, screens: ScreenInfo[]): ScreenInfo | null {
  let best: ScreenInfo | null = null, area = 0;
  for (const s of screens) {
    const i = boxIntersection(s.frame, frame);
    if (i !== null && i.w * i.h > area) {
      best = s;
      area = i.w * i.h;
    }
  }
  return best;
}

/** The screen under the middle of `figure`'s bottom edge, else the main one. */
export function screenUnderFoot(figure: Rect, screens: ScreenInfo[]): ScreenInfo | undefined {
  const foot = { x: figure.x + figure.w / 2, y: figure.y };
  return screens.find((s) => boxContains(s.frame, foot)) ?? screens[0];
}

/** Moves `origin` so a window of `size` lies inside `visibleFrame`, keeping its bottom-left on screen if it is larger. */
export function clamp(origin: Point, size: { w: number; h: number }, visibleFrame: Rect): Point {
  const vf = visibleFrame;
  return { x: Math.max(vf.x, Math.min(origin.x, vf.x + vf.w - size.w)), y: Math.max(vf.y, Math.min(origin.y, vf.y + vf.h - size.h)) };
}

/** Bottom-right of the main screen's visible frame, MARGIN points from its right and bottom edges; `unit` is the main
 *  screen's placement units per point. */
export function defaultOrigin(size: { w: number; h: number }, screens: ScreenInfo[], unit: number): Point | null {
  const main = screens[0];
  if (main === undefined) return null;
  const vf = main.visibleFrame;
  return clamp({ x: vf.x + vf.w - MARGIN * unit - size.w, y: vf.y + MARGIN * unit }, size, vf);
}

/** The fullscreen viewport's default anchor on a screen: 200 pt in from its right, on its visible bottom; `unit` is the
 *  screen's placement units per point. */
export function defaultAnchor(visibleFrame: Rect, unit: number): Point {
  return { x: visibleFrame.x + visibleFrame.w - 200 * unit, y: visibleFrame.y };
}

/** What the files name the display of a `ScreenInfo.id` by (PlacementSpace.displayKey); null for one they cannot name now,
 *  on which nothing is recorded or restored. */
export type DisplayKey = (id: number) => number | string | null;

/** window-positions.json: character → display key → the window's bottom-left. */
export type Positions = Record<string, Record<string, Point>>;
/** placements.json (fullscreen viewport only): character → display key → the last placement. */
export type Placements = Record<string, Record<string, { x: number; y: number; scale: number }>>;

/** All or nothing: one malformed entry and the whole file reads as empty. */
function decode<T>(v: unknown, keys: string[]): Record<string, Record<string, T>> {
  if (!isObject(v)) return {};
  const out: Record<string, Record<string, T>> = {};
  for (const [character, displays] of Object.entries(v)) {
    if (!isObject(displays)) return {};
    out[character] = {};
    for (const [display, entry] of Object.entries(displays)) {
      if (!isObject(entry) || !keys.every((k) => num(entry[k]) !== null)) return {};
      out[character][display] = Object.fromEntries(keys.map((k) => [k, entry[k]])) as T;
    }
  }
  return out;
}

export const decodePositions = (v: unknown): Positions => decode<Point>(v, ['x', 'y']);
export const decodePlacements = (v: unknown): Placements => decode<{ x: number; y: number; scale: number }>(v, ['x', 'y', 'scale']);

/** `frame`'s origin under the display it mostly lies on; null for a frame on no display or on one without a key. */
export function withPosition(positions: Positions, character: string, frame: Rect, screens: ScreenInfo[], key: DisplayKey): Positions | null {
  const screen = screenFor(frame, screens), name = screen && key(screen.id);
  if (name === null) return null;
  return { ...positions, [character]: { ...positions[character], [String(name)]: { x: frame.x, y: frame.y } } };
}

/** The record for the window's display clamped onto that screen, else the default; `unit` as defaultOrigin's. */
export function windowTarget(positions: Positions, character: string, frame: Rect, screens: ScreenInfo[], key: DisplayKey, unit: number): Point | null {
  const screen = screenFor(frame, screens), name = screen && key(screen.id);
  const origin = name === null ? undefined : positions[character]?.[String(name)];
  if (screen !== null && origin !== undefined) return clamp(origin, frame, screen.visibleFrame);
  return defaultOrigin(frame, screens, unit);
}

/** `state[key][character]` of state.json's per-character saves. */
const perCharacter = (state: Record<string, unknown>, key: string, character: string): unknown => {
  const per = state[key];
  return isObject(per) ? per[character] : undefined;
};

/** The character's remembered appearance id. */
export function savedAppearance(state: Record<string, unknown>, character: string): string | null {
  const id = perCharacter(state, 'last_appearance', character);
  return typeof id === 'string' ? id : null;
}

/** The character's remembered hidden layers. */
export function savedHiddenLayers(state: Record<string, unknown>, character: string): string[] | null {
  const hidden = perCharacter(state, 'hidden_layers', character);
  return Array.isArray(hidden) && hidden.every((h) => typeof h === 'string') ? hidden : null;
}

/** The character's remembered window scale. */
export function savedWindowScale(state: Record<string, unknown>, character: string): number | null {
  const scale = perCharacter(state, 'window_scale', character);
  return typeof scale === 'number' ? scale : null;
}

/** The character's latest fullscreen scale, on any display. */
export function savedFullscreenScale(state: Record<string, unknown>, character: string): number | null {
  const scale = perCharacter(state, 'fullscreen_scale', character);
  return typeof scale === 'number' ? scale : null;
}

/** The character's last fullscreen display while it is connected, else the main one; undefined without screens. */
export function launchDisplay(state: Record<string, unknown>, character: string, screens: ScreenInfo[], key: DisplayKey): ScreenInfo | undefined {
  const last = perCharacter(state, 'last_display', character);
  const named = typeof last === 'number' || typeof last === 'string';
  return screens.find((s) => named && key(s.id) === last) ?? screens[0];
}

/** printf's `%.<digits>f`: an exact tie rounds to even, where toFixed rounds it away from 0. */
export function fixed(value: number, digits: number): string {
  const sign = value < 0 || Object.is(value, -0) ? '-' : '';
  // toFixed(100) is the exact decimal expansion of any value a placement can hold.
  const exact = Math.abs(value).toFixed(100), dot = exact.indexOf('.');
  if (!/^50*$/.test(exact.slice(dot + 1 + digits))) return `${sign}${Math.abs(value).toFixed(digits)}`;
  let n = BigInt(exact.slice(0, dot) + exact.slice(dot + 1, dot + 1 + digits));
  if (n % 2n === 1n) n += 1n;
  const s = n.toString().padStart(digits + 1, '0');
  return `${sign}${digits > 0 ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s}`;
}

/** `--agentic-complex-placement`'s value, `%.1f,%.1f,%.3f`. */
export function placementArgument(p: { x: number; y: number; scale: number }): string {
  return `${fixed(p.x, 1)},${fixed(p.y, 1)},${fixed(p.scale, 3)}`;
}
