// The game's card-table art the app carries, served under game-ui/cardtable/ of the page's origin: the 2D cards (face2d.json),
// the shop's catalogue and icons (shop/), and the table's HUD pieces by their game names (hud/). Every URL of it is built here.
import { useEffect, useState } from 'react';
import type { CardEnh, CardFaces, CardRainbow, CardStyle, CardSuit, ShopArt, ShopEntry } from '../../../bridge';

const ROOT = '/game-ui/cardtable/';

/** The URL of `path` under game-ui/cardtable/. */
export const gameUi = (path: string) => new URL(path, new URL(ROOT, window.location.href)).href;

/** A HUD piece by its game sprite name. */
export const hud = (name: string) => gameUi(`hud/${name}.png`);

const SUITS: readonly CardSuit[] = ['spades', 'hearts', 'diamonds', 'clubs'];
const RANKS = Array.from({ length: 13 }, (_, i) => String(i + 1));
const ENHS: readonly CardEnh[] = ['colorful', 'gold', 'rewind', 'kingdom'];

type Doc = Record<string, unknown>;
const isDoc = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);
const image = (v: unknown) => (typeof v === 'string' && v !== '' ? gameUi(v) : null);
const colour = (v: unknown) =>
  Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number, number, number]) : null;

function byRank(v: unknown): Record<string, string> | null {
  const images = isDoc(v) ? RANKS.map((r) => image(v[r])) : [];
  return images.length > 0 && images.every((p) => p !== null) ? Object.fromEntries(RANKS.map((r, i) => [r, images[i]!])) : null;
}

function bySuit<T>(v: unknown, read: (v: unknown) => T | null): Record<CardSuit, T> | null {
  const values = isDoc(v) ? SUITS.map((s) => read(v[s])) : [];
  return values.length > 0 && values.every((x) => x !== null) ? (Object.fromEntries(SUITS.map((s, i) => [s, values[i]!])) as Record<CardSuit, T>) : null;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pair = (v: unknown) => (Array.isArray(v) && v.length === 2 && v.every((n) => num(n) !== null) ? (v as [number, number]) : null);

/** A texture property's scale and offset as [sx, sy, ox, oy]; null where either does not read. */
function st(m: Doc): [number, number, number, number] | null {
  const s = pair(m.scale), o = pair(m.offset);
  return s && o ? [...s, ...o] : null;
}

/** The rainbow layer of a style's front material: none without the _PLAYINGCARD_RAINBOW keyword, a strip image, or with a value
 *  that does not read. */
function rainbowOf(side: unknown): CardRainbow | null {
  if (!isDoc(side) || !Array.isArray(side.keywords) || !side.keywords.includes('_PLAYINGCARD_RAINBOW') || !isDoc(side.properties)) return null;
  const p = side.properties, lutMap = p._RainbowLUT, noiseMap = p._RainbowNoise, tint = colour(p._RainbowTint);
  const lut = isDoc(lutMap) ? image(lutMap.png) : null;
  const lutST = isDoc(lutMap) ? st(lutMap) : null, noiseST = isDoc(noiseMap) ? st(noiseMap) : null;
  const intensity = num(p._RainbowIntensity), flow = num(p._RainbowLutFlowSpeed);
  const affectBase = num(p._RainbowAffectBaseColor), affectEmissive = num(p._RainbowAffectEmissive);
  if (!lut || !lutST || !noiseST || !tint || intensity === null || flow === null || affectBase === null || affectEmissive === null) return null;
  return { lut, noise: image((noiseMap as Doc).png), lutST, noiseST, intensity, tint: [tint[0], tint[1], tint[2]], flow, affectBase, affectEmissive };
}

/** face2d.json `styles`: each enhance whose back reads, its face the style's base map (the plain face where that map is a rank
 *  image) tinted by its base colour, with the rainbow layer where its material has one. */
function cardStyles(v: unknown, face: string, ranks: Set<string>): Partial<Record<CardEnh, CardStyle>> | null {
  if (!isDoc(v)) return null;
  const prop = (s: unknown, side: string, key: string) => {
    const p = isDoc(s) && isDoc(s[side]) ? s[side].properties : null;
    return isDoc(p) ? p[key] : undefined;
  };
  const map = (s: unknown, side: string) => {
    const m = prop(s, side, '_BaseColorMap');
    return isDoc(m) ? image(m.png) : null;
  };
  const styles = ENHS.flatMap((e) => {
    const front = map(v[e], 'front'), back = map(v[e], 'back');
    const tint = colour(prop(v[e], 'front', '_BaseColor')) ?? ([1, 1, 1, 1] as [number, number, number, number]);
    const rainbow = rainbowOf(isDoc(v[e]) ? v[e].front : null);
    return back ? [[e, { face: front && !ranks.has(front) ? front : face, back, tint, ...(rainbow && { rainbow }) }] as const] : [];
  });
  return styles.length > 0 ? Object.fromEntries(styles) : null;
}

/** face2d.json as the page draws it; null with a part that does not read. */
export function readFace2d(f: unknown): Omit<CardFaces, 'shop'> | null {
  if (!isDoc(f)) return null;
  const size = Array.isArray(f.size) && f.size.length === 2 && f.size.every((n) => typeof n === 'number' && n > 0) ? (f.size as [number, number]) : null;
  const face = image(f.face), back = image(f.back), rank = byRank(f.rank), suit = bySuit(f.suit, byRank), rankColor = bySuit(f.rank_color, colour);
  if (!size || !face || !back || !rank || !suit || !rankColor) return null;
  const enh = cardStyles(f.styles, face, new Set(Object.values(rank)));
  return { size, face, back, rank, suit, rankColor, ...(enh && { enh }) };
}

/** shop/catalogue.json: the game's words and icons for agentd's ids; an entry without a name is left out. */
export function readCatalogue(doc: unknown): ShopArt | null {
  if (!isDoc(doc)) return null;
  const entry = (v: Doc): ShopEntry | null =>
    typeof v.name === 'string' && v.name !== '' ? { name: v.name, desc: typeof v.description === 'string' ? v.description : '', icon: image(v.icon) } : null;
  const byId = <T>(v: unknown, read: (v: Doc) => T | null, keys?: readonly string[]) =>
    Object.fromEntries(
      (Array.isArray(v) ? v : []).flatMap((e) => {
        const r = isDoc(e) && typeof e.id === 'string' && (!keys || keys.includes(e.id)) ? read(e) : null;
        return r === null ? [] : [[(e as { id: string }).id, r] as const];
      }),
    );
  return {
    relics: byId(doc.relics, (v) => {
      const e = entry(v);
      return e && { ...e, extra: v.extra === true };
    }),
    goods: byId(doc.goods, entry),
    enhances: byId(doc.enhances, entry, ENHS),
    effects: Object.fromEntries(
      (isDoc(doc.effect_types) ? Object.values(doc.effect_types) : []).flatMap((v) => {
        const i = isDoc(v) && typeof v.type === 'string' ? image(v.icon) : null;
        return i === null ? [] : [[(v as { type: string }).type, i] as const];
      }),
    ),
    report: typeof doc.report === 'string' ? doc.report : null,
  };
}

const json = (path: string) =>
  fetch(gameUi(path)).then(
    (r) => (r.ok ? (r.json() as Promise<unknown>).catch(() => null) : null),
    () => null,
  );

/** The game's cards and shop catalogue: `faces` null until they read; `missing` once face2d.json did not read, when no card
 *  face can be shown. */
export function useCardArt(): { faces: CardFaces | null; missing: boolean } {
  const [art, setArt] = useState<{ faces: CardFaces | null; missing: boolean }>({ faces: null, missing: false });
  useEffect(() => {
    let alive = true;
    void Promise.all([json('face2d.json'), json('shop/catalogue.json')]).then(
      ([f, c]) => {
        let art: { faces: CardFaces | null; missing: boolean };
        try {
          const faces = readFace2d(f);
          const shop = readCatalogue(c);
          art = faces ? { faces: { ...faces, ...(shop && { shop }) }, missing: false } : { faces: null, missing: true };
        } catch {
          art = { faces: null, missing: true };
        }
        if (alive) setArt(art);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);
  return art;
}
