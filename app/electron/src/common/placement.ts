// Where the avatar's anchor goes and what is remembered per character and display. Every point and rect is in one global
// space with y up and `screens[0]` the main display (src/main/platform/screens.ts maps each platform onto it).
import { type Box, boxContains, boxIntersection } from './c3.ts';
import { isObject } from './json.ts';
import { asObject, finiteNumber } from '../../../../protocol/ui-bridge/values.mts';

export interface Point { x: number; y: number }
/** `x`, `y` is the bottom-left corner. */
export type Rect = Box;
/** A display; `id` is the one C3 `display_id` and the files use. */
export interface ScreenInfo { id: number; frame: Rect; visibleFrame: Rect }

export const maxX = (r: Rect): number => r.x + r.w;
export const maxY = (r: Rect): number => r.y + r.h;
export const midX = (r: Rect): number => r.x + r.w / 2;
export const midY = (r: Rect): number => r.y + r.h / 2;
export const offset = (r: Rect, dx: number, dy: number): Rect => ({ x: r.x + dx, y: r.y + dy, w: r.w, h: r.h });
export const sameRect = (a: Rect | null, b: Rect | null): boolean => a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
/** Half-open like `boxContains`. */
export const contains = (r: Rect, x: number, y: number): boolean => x >= r.x && x < maxX(r) && y >= r.y && y < maxY(r);

/** A C3 `placement`: the anchor, the scale and the display it is on. */
export interface AvatarPlacement { x: number; y: number; scale: number; displayId: number }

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

/** The screen under the middle of `figure`'s bottom edge, else the one that shows most of it, else the main one. */
export function screenUnderFoot(figure: Rect, screens: ScreenInfo[]): ScreenInfo | undefined {
  const foot = { x: figure.x + figure.w / 2, y: figure.y };
  return screens.find((s) => boxContains(s.frame, foot)) ?? screenFor(figure, screens) ?? screens[0];
}

/** Her default anchor on a screen: 200 pt in from its right, on its visible bottom; `unit` is the
 *  screen's placement units per point. */
export function defaultAnchor(visibleFrame: Rect, unit: number): Point {
  return { x: visibleFrame.x + visibleFrame.w - 200 * unit, y: visibleFrame.y };
}

/** What state.json names the display of a `ScreenInfo.id` by (PlacementSpace.displayKey); null for one it cannot name now,
 *  on which nothing is recorded or restored. */
export type DisplayKey = (id: number) => string | null;

/** state.json's `placement` of one character: her last display, her scale on all of them and her anchor on each, by display key. */
export interface SavedPlace { display: string | null; scale: number; at: Record<string, Point> }
export type SavedPlaces = Record<string, SavedPlace>;

function points(v: unknown): Record<string, Point> {
  const out: Record<string, Point> = {};
  for (const [display, p] of Object.entries(asObject(v) ?? {})) {
    const x = finiteNumber(asObject(p)?.x), y = finiteNumber(asObject(p)?.y);
    if (x !== null && y !== null) out[display] = { x, y };
  }
  return out;
}

/** A malformed entry drops only itself. */
export function decodePlaces(v: unknown): SavedPlaces {
  const out: SavedPlaces = {};
  for (const [character, entry] of Object.entries(asObject(v) ?? {})) {
    const e = asObject(entry), scale = finiteNumber(e?.scale);
    if (e && scale !== null) out[character] = { display: typeof e.display === 'string' ? e.display : null, scale, at: points(e.at) };
  }
  return out;
}

/** The places of the older placements.json (character → display → x, y, scale) and state.json's `fullscreen_scale` and `last_display`. */
export function olderPlaces(file: Record<string, unknown>, state: Record<string, unknown>): SavedPlaces {
  const out: SavedPlaces = {};
  for (const character of new Set([...Object.keys(file), ...Object.keys(asObject(state.fullscreen_scale) ?? {})])) {
    const last = perCharacter(state, 'last_display', character), at = asObject(file[character]) ?? {};
    const scale = [perCharacter(state, 'fullscreen_scale', character), ...[at[String(last)], ...Object.values(at)].map((e) => asObject(e)?.scale)]
      .map(finiteNumber).find((s) => s !== null);
    if (scale != null) out[character] = { display: typeof last === 'number' || typeof last === 'string' ? String(last) : null, scale, at: points(at) };
  }
  return out;
}

/** `place` with the displays an older version named by number under their keys, once every connected display has one; the
 *  number of a display that is not connected goes. */
export function keyedPlace(place: SavedPlace, screens: ScreenInfo[], key: DisplayKey): SavedPlace {
  const names = new Map(screens.map((s) => [String(s.id), key(s.id)]));
  if (names.size === 0 || [...names.values()].includes(null)) return place;
  const name = (display: string | null) => (display !== null && /^\d+$/.test(display) ? names.get(display) ?? null : display);
  // Object keys that are numbers come first, so a place saved under the key itself wins.
  return { ...place, display: name(place.display), at: Object.fromEntries(Object.entries(place.at)
    .flatMap(([display, p]) => { const n = name(display); return n === null ? [] : [[n, p]]; })) };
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

/** The one layer her renderer lists (C3 `layers`): the weapon some motions put in her hands. */
export const WEAPON = 'weapon';

/** The character's remembered hidden layers. */
export function savedHiddenLayers(state: Record<string, unknown>, character: string): string[] | null {
  const hidden = perCharacter(state, 'hidden_layers', character);
  return Array.isArray(hidden) && hidden.every((h) => typeof h === 'string') ? hidden : null;
}

/** `--agentic-complex-placement`'s value. */
export function placementArgument(p: { x: number; y: number; scale: number }): string {
  return `${p.x.toFixed(1)},${p.y.toFixed(1)},${p.scale.toFixed(3)}`;
}
