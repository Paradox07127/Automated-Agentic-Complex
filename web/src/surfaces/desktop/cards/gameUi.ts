// The game's card-table art the app carries, served under game-ui/cardtable/ of the page's origin: the 2D cards (face2d.json),
// the shop's catalogue and icons (shop/), and the table's HUD pieces by their game names (hud/). Every URL of it is built here.
import i18next from 'i18next';
import { useEffect, useState } from 'react';
import type { UiLanguage } from '../../../../../protocol/i18n/language.mts';
import type { CardEnh, CardFaces, CardParallax, CardRainbow, CardStyle, CardSuit, ShopArt, ShopEntry } from '../../../bridge';

const ROOT = '/game-ui/cardtable/';

export const gameUi = (path: string) => new URL(path, new URL(ROOT, window.location.href)).href;

/** A HUD piece by its game sprite name. */
export const hud = (name: string) => gameUi(`hud/${name}.png`);

/** In the game's order for a choice and a deck's count: ♠ ♥ ♣ ♦. */
export const SUITS: readonly CardSuit[] = ['spades', 'hearts', 'clubs', 'diamonds'];

type Rgba = [number, number, number, number];

/** A material's texture: its PNG, null for none, with its scale and offset. */
interface Texture {
  png: string | null;
  scale: [number, number];
  offset: [number, number];
}

interface Side {
  keywords: string[];
  properties: {
    _BaseColor: Rgba;
    _BaseColorMap: Texture;
    _RainbowLUT: Texture;
    _RainbowNoise: Texture;
    _RainbowTint: Rgba;
    _RainbowIntensity: number;
    _RainbowLutFlowSpeed: number;
    _RainbowAffectBaseColor: number;
    _RainbowAffectEmissive: number;
    _ParallaxMap: Texture;
    _ParallaxNoiseMap: Texture;
    _ParallaxNoiseStrength: number;
    _ParallaxTint: Rgba;
    _ParallaxSteps: number;
    _ParallaxUVScale: number;
    _ParallaxColorAtten: number;
    _ParallaxLoopSpeed: number;
  };
}

/** face2d.json, its paths relative to ROOT. */
interface Face2dFile {
  size: [number, number];
  face: string;
  back: string;
  rank: Record<string, string>;
  suit: Record<CardSuit, Record<string, string>>;
  joker: CardFaces['joker'];
  rank_color: Record<CardSuit, Rgba>;
  styles: Partial<Record<CardEnh, { front: Side; back: Side }>>;
}

interface Entry {
  id: string;
  name: Record<UiLanguage, string> | null;
  description: Record<UiLanguage, string> | null;
  icon: string | null;
}

/** shop/catalogue.json: the game's words and icons for agentd's ids. */
interface CatalogueFile {
  card_changes: (Entry & { kind: 'rank' | 'suit' | 'enhance' | 'delete'; enh: string | null; suit: string | null; rank: number | null })[];
  relics: Entry[];
  goods: Entry[];
  enhances: Entry[];
  effect_types: Record<string, { type: string | null; icon: string }>;
}

const urls = <K extends string>(images: Record<K, string>) =>
  Object.fromEntries(Object.entries<string>(images).map(([k, v]) => [k, gameUi(v)])) as Record<K, string>;
const st = ({ scale, offset }: Texture): [number, number, number, number] => [...scale, ...offset];

/** The rainbow layer of a style's front material; none without the _PLAYINGCARD_RAINBOW keyword. */
function rainbowOf({ keywords, properties: p }: Side): CardRainbow | undefined {
  if (!keywords.includes('_PLAYINGCARD_RAINBOW')) return undefined;
  const [r, g, b] = p._RainbowTint, noise = p._RainbowNoise;
  return {
    lut: gameUi(p._RainbowLUT.png!), noise: noise.png && gameUi(noise.png), lutST: st(p._RainbowLUT), noiseST: st(noise), intensity: p._RainbowIntensity,
    tint: [r, g, b], flow: p._RainbowLutFlowSpeed, affectBase: p._RainbowAffectBaseColor, affectEmissive: p._RainbowAffectEmissive,
  };
}

function parallaxOf({ properties: p }: Side): CardParallax {
  const [r, g, b] = p._ParallaxTint;
  return {
    map: gameUi(p._ParallaxMap.png!), noise: gameUi(p._ParallaxNoiseMap.png!), mapST: st(p._ParallaxMap), noiseST: st(p._ParallaxNoiseMap),
    strength: p._ParallaxNoiseStrength, tint: [r, g, b], steps: Math.min(5, Math.max(1, Math.trunc(p._ParallaxSteps))), uvScale: p._ParallaxUVScale,
    atten: p._ParallaxColorAtten, loop: p._ParallaxLoopSpeed,
  };
}

function facesOf(f: Face2dFile, shop: ShopArt): CardFaces {
  const ranks = new Set(Object.values(f.rank));
  return {
    size: f.size, face: gameUi(f.face), back: gameUi(f.back), rank: urls(f.rank), joker: urls(f.joker), rankColor: f.rank_color, shop,
    suit: Object.fromEntries(Object.entries(f.suit).map(([s, images]) => [s, urls(images)])) as CardFaces['suit'],
    enh: Object.fromEntries(Object.entries(f.styles).map(([e, { front, back }]): [string, CardStyle] => {
      const face = front.properties._BaseColorMap.png!, rainbow = rainbowOf(front);
      const parallax = front.keywords.includes('_PLAYINGCARD_PARALLAX') ? { front: parallaxOf(front), back: parallaxOf(back) } : undefined;
      // A rank image as the base map stands for the plain face.
      return [e, { face: gameUi(ranks.has(face) ? f.face : face), back: gameUi(back.properties._BaseColorMap.png!), tint: front.properties._BaseColor, ...(rainbow && { rainbow }), ...(parallax && { parallax }) }];
    })),
  };
}

function shopOf(c: CatalogueFile): ShopArt {
  const lang = i18next.language as UiLanguage;
  // A relic pool of the goods has no name.
  const byId = (entries: Entry[]) =>
    Object.fromEntries(entries.flatMap((e): [string, ShopEntry][] => (e.name ? [[e.id, { name: e.name[lang], desc: e.description?.[lang] ?? '', icon: e.icon && gameUi(e.icon) }]] : [])));
  return {
    relics: byId(c.relics),
    goods: byId(c.goods),
    enhances: byId(c.enhances),
    changes: byId(c.card_changes.map((e) => ({ ...e, id: e.kind === 'enhance' ? `enh:${e.enh}` : `${e.kind}:${e.suit ?? e.rank ?? e.kind}` }))),
    effects: Object.fromEntries(Object.values(c.effect_types).flatMap((v) => (v.type ? [[v.type, gameUi(v.icon)]] : []))),
  };
}

const json = <T>(path: string) => fetch(gameUi(path)).then((r) => r.json() as Promise<T>);

export type GuideMode = 'blackjack' | 'landlord';

/** A page of the game's picture tutorial, its picture under the card table's art. */
interface GuidePage {
  image: string;
  title: Record<UiLanguage, string>;
  desc: Record<UiLanguage, string>;
}

/** The pages of one mode's tutorial, in the user's language; rejects when the app has no card art. */
export const guidePages = (mode: GuideMode) => json<Record<GuideMode, GuidePage[]>>('guide/intro.json').then((doc) => {
  const lang = i18next.language as UiLanguage;
  return doc[mode].map((p) => ({ image: gameUi(p.image), title: p.title[lang], desc: p.desc[lang] }));
});

/** The game's cards and shop catalogue: `faces` null until they read; `missing` when the app has no card art. */
export function useCardArt(): { faces: CardFaces | null; missing: boolean } {
  const [art, setArt] = useState<{ faces: CardFaces | null; missing: boolean }>({ faces: null, missing: false });
  useEffect(() => {
    let alive = true;
    void Promise.all([json<Face2dFile>('face2d.json'), json<CatalogueFile>('shop/catalogue.json')])
      .then(([f, c]) => ({ faces: facesOf(f, shopOf(c)), missing: false }), () => ({ faces: null, missing: true }))
      .then((next) => alive && setArt(next));
    return () => {
      alive = false;
    };
  }, []);
  return art;
}
