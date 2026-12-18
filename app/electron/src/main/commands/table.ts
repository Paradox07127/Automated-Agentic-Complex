// 桌面打牌's table room: agentd opens it at a game's start and closes it at the game's end with `/feed` `room` events. The
// shell sends each to the renderer as C3 `room` (HostLink.sendRoom), answers it with `POST /play/blackjack/receipts`, and
// keeps the cards overlay up while she sits at the table, told where her head and her cards are and given the card art and
// shop catalogue of the app's game UI art (game-ui/cardtable/). Platform-free.
import { join } from 'node:path';
import type { Box, C3Message } from '../../common/c3.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { Rect } from '../../common/placement.ts';
import type { CardFaces, CardsOverlayWindow, Suit } from '../cards-overlay.ts';
import { loadCatalogCharacter } from '../catalog.ts';
import type { CharacterPackage } from '../character-package.ts';
import { finite, type Region } from '../interactive-overlay.ts';
import type { CommandResult, HostLink, LinkEvent } from '../renderer/link.ts';

/** The renderer's C3 event with her seat as the open's ack has it, sent again when its camera or window changes. */
export const ROOM_SEAT = 'room_seat';

/** The one room agentd opens; the renderer hosts open her table for a C3 `room` dir whose last part is this. */
export const TABLE_ROOM = 'cardtable';

/** Her package as the table reads it. */
export type TablePackage = Pick<CharacterPackage, 'path' | 'has'>;

/** The bytes of game-ui/cardtable/`path`; null when it does not read. */
export type TableArt = (path: string) => Buffer | null;

/** Character `id`'s package in the library at `catalog`; null for an id it lacks or a package that does not open. */
export function characterPackage(catalog: string, id: string): CharacterPackage | null {
  try {
    return loadCatalogCharacter(catalog, id)?.package ?? null;
  } catch {
    return null;
  }
}

/** seq: the feed event's. `open`: the room's id. */
export type FeedRoom = { seq: number; requestId: string; open: string; station: string; stage: 'band' }
  | { seq: number; requestId: string; close: true };

/** Her head and her cards on the table, in points from the top-left of her window. */
export interface RoomSeat { head: Region; hand: Region }

const OPEN_KEYS = ['seq', 'request_id', 'open', 'station', 'stage'], CLOSE_KEYS = ['seq', 'request_id', 'close'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Null for another event or one that does not decode. */
export function feedRoom(e: { event: string; data: string }): FeedRoom | null {
  if (e.event !== 'room') return null;
  let v: unknown;
  try {
    v = JSON.parse(e.data);
  } catch {
    return null;
  }
  if (!isObject(v) || !Number.isInteger(v.seq) || typeof v.request_id !== 'string' || !/^[0-9a-f]{16}$/.test(v.request_id)) return null;
  const keys = Object.keys(v), seq = v.seq as number, requestId = v.request_id;
  if (v.close === true) return keys.every((k) => CLOSE_KEYS.includes(k)) ? { seq, requestId, close: true } : null;
  const { open, station, stage } = v;
  return keys.every((k) => OPEN_KEYS.includes(k)) && typeof open === 'string' && open !== '' && typeof station === 'string'
    && station !== '' && stage === 'band' ? { seq, requestId, open, station, stage } : null;
}

const region = (v: unknown): Region | null => (isObject(v) && finite(v.x, v.y, v.width, v.height) && (v.width as number) >= 0
  && (v.height as number) >= 0 ? { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number } : null);

/** `head` and `hand` of an open's ack or a ROOM_SEAT event; null without both. */
export function roomSeat(m: C3Message | null): RoomSeat | null {
  const head = region(m?.head), hand = region(m?.hand);
  return head && hand ? { head, hand } : null;
}

/** `r`, in points from the top-left of her window, in the placement space (y up), where her window's frame is `frame`. */
export function windowToPlacement(r: Region, frame: Rect): Rect {
  return { x: frame.x + r.x, y: frame.y + frame.h - (r.y + r.height), w: r.width, h: r.height };
}

const SUITS: readonly Suit[] = ['spades', 'hearts', 'diamonds', 'clubs'];
const RANKS = Array.from({ length: 13 }, (_, i) => String(i + 1));
/** A `face2d` image: a PNG right under game-ui/cardtable/cards/2d/. */
const FACE2D_IMAGE = /^cards\/2d\/[\w-]+\.png$/;
/** A shop icon: a PNG right under game-ui/cardtable/shop/icons/. */
const SHOP_ICON = /^shop\/icons\/[\w-]+\.png$/;

/** game-ui/cardtable/`path` as JSON; undefined when it is missing or does not parse. */
function artJson(art: TableArt, path: string): unknown {
  try {
    return JSON.parse(art(path)?.toString('utf8') ?? '');
  } catch {
    return undefined;
  }
}

/** agentd's card enhances (a card's `enh`). */
export type Enh = 'colorful' | 'gold' | 'rewind' | 'kingdom';
const ENHS: readonly Enh[] = ['colorful', 'gold', 'rewind', 'kingdom'];

/** An enhanced card's look (`face2d.styles.<enh>`): its face image in place of `face`, multiplied by `tint`, and its back. */
export interface CardStyle { face: string; back: string; tint: [number, number, number, number] }

export interface ShopEntry { name: string; desc: string; icon: string | null }

/** game-ui/cardtable/shop/catalogue.json, icons as URLs: the game's words and pictures for agentd's ids. */
export interface ShopArt {
  /** By relic id; `extra` takes no relic slot. */
  relics: Record<string, ShopEntry & { extra: boolean }>;
  /** Card packs and card changes by their shop id. */
  goods: Record<string, ShopEntry>;
  enhances: Partial<Record<Enh, ShopEntry>>;
  /** Icon by the type of a `relic` event's effect. */
  effects: Record<string, string>;
  /** The line under a relic's name in the effect report; null for none. */
  report: string | null;
}

/** `cards.onFaces`: the card art, enhanced looks when the art has them, and the shop's catalogue when it has one. */
export type RoomArt = CardFaces & { enh?: Partial<Record<Enh, CardStyle>>; shop?: ShopArt };

const colour = (v: unknown) => (Array.isArray(v) && v.length === 4 && finite(...v) ? (v as [number, number, number, number]) : null);

/** `face2d.styles`: each enhance whose back reads, its face the style's base map (the plain `face` where that map is a rank
 *  image, as the game's rewind and kingdom styles have) tinted by its base colour; null without any. */
function cardStyles(v: unknown, image: (v: unknown) => string | null, face: string, ranks: Set<string>): Partial<Record<Enh, CardStyle>> | null {
  if (!isObject(v)) return null;
  const prop = (s: unknown, side: string, key: string) => {
    const p = isObject(s) && isObject(s[side]) ? s[side].properties : null;
    return isObject(p) ? p[key] : undefined;
  };
  const map = (s: unknown, side: string) => {
    const m = prop(s, side, '_BaseColorMap');
    return isObject(m) ? image(m.png) : null;
  };
  const styles = ENHS.flatMap((e) => {
    const front = map(v[e], 'front'), back = map(v[e], 'back');
    const tint = colour(prop(v[e], 'front', '_BaseColor')) ?? [1, 1, 1, 1] as [number, number, number, number];
    return back ? [[e, { face: front && !ranks.has(front) ? front : face, back, tint }] as const] : [];
  });
  return styles.length > 0 ? Object.fromEntries(styles) : null;
}

/** The shop's catalogue: shop/catalogue.json of `art`, icons (paths under game-ui/cardtable/) as `url` makes them; an entry
 *  without a name is left out and an icon outside shop/icons/ is none. Null without a catalogue. */
export function tableShop(art: TableArt, url: (path: string) => string): ShopArt | null {
  const doc = artJson(art, 'shop/catalogue.json');
  if (!isObject(doc)) return null;
  const icon = (v: unknown) => (typeof v === 'string' && SHOP_ICON.test(v) ? url(v) : null);
  const entry = (v: unknown): ShopEntry | null => (isObject(v) && typeof v.name === 'string' && v.name !== ''
    ? { name: v.name, desc: typeof v.description === 'string' ? v.description : '', icon: icon(v.icon) } : null);
  const byId = <T>(v: unknown, read: (v: Record<string, unknown>) => T | null, keys?: readonly string[]) => Object.fromEntries(
    (Array.isArray(v) ? v : []).flatMap((e) => {
      const r = isObject(e) && typeof e.id === 'string' && (!keys || keys.includes(e.id)) ? read(e) : null;
      return r === null ? [] : [[(e as { id: string }).id, r] as const];
    }));
  return {
    relics: byId(doc.relics, (v) => {
      const e = entry(v);
      return e && { ...e, extra: v.extra === true };
    }),
    goods: byId(doc.goods, entry),
    enhances: byId(doc.enhances, entry, ENHS),
    effects: Object.fromEntries((isObject(doc.effect_types) ? Object.values(doc.effect_types) : []).flatMap((v) => {
      const i = isObject(v) && typeof v.type === 'string' ? icon(v.icon) : null;
      return i === null ? [] : [[(v as { type: string }).type, i] as const];
    })),
    report: null,
  };
}

/** The page's card art: face2d.json of `art` (the cards' `face2d`) with each image (a path under game-ui/cardtable/) as `url`
 *  makes it; null without one or with a part that does not read. Its `enh` adds the enhanced looks that read. */
export function tableFaces(art: TableArt, url: (path: string) => string): RoomArt | null {
  const f = artJson(art, 'face2d.json');
  if (!isObject(f)) return null;
  const image = (v: unknown) => (typeof v === 'string' && FACE2D_IMAGE.test(v) ? url(v) : null);
  const byRank = (v: unknown) => {
    const images = isObject(v) ? RANKS.map((r) => image(v[r])) : [];
    return images.length > 0 && images.every((p) => p !== null) ? Object.fromEntries(RANKS.map((r, i) => [r, images[i]!])) : null;
  };
  const bySuit = <T>(v: unknown, read: (v: unknown) => T | null) => {
    const values = isObject(v) ? SUITS.map((s) => read(v[s])) : [];
    return values.length > 0 && values.every((x) => x !== null) ? (Object.fromEntries(SUITS.map((s, i) => [s, values[i]!])) as Record<Suit, T>) : null;
  };
  const size = Array.isArray(f.size) && f.size.length === 2 && finite(...f.size) && f.size.every((n: number) => n > 0) ? (f.size as [number, number]) : null;
  const face = image(f.face), back = image(f.back), rank = byRank(f.rank), suit = bySuit(f.suit, byRank), rankColor = bySuit(f.rank_color, colour);
  const enh = face && rank ? cardStyles(f.styles, image, face, new Set(Object.values(rank))) : null;
  return size && face && back && rank && suit && rankColor ? { size, face, back, rank, suit, rankColor, ...(enh && { enh }) } : null;
}

export type TableOverlay = Pick<CardsOverlayWindow, 'open' | 'start' | 'close' | 'place' | 'toPage' | 'seat' | 'faces'>;

export interface CardTableOptions {
  link: Pick<HostLink, 'sendRoom' | 'avatarFrame' | 'on'>;
  overlay(): TableOverlay | null;
  /** Her character's id; null when she has none. */
  character(): string | null;
  /** Character `id`'s package; null when it does not open (characterPackage). */
  package(id: string): TablePackage | null;
  /** The card table's game UI art, as the pages get it. */
  art: TableArt;
  /** The URL a page loads game-ui/cardtable/`path` from. */
  artUrl(path: string): string;
  /** A C3 global rect in the placement space. */
  fromC3(b: Box): Rect;
  /** agentd's HTTP API. */
  post(path: string, body: unknown): Promise<{ status: number }>;
  get(path: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  /** The companion log. */
  log(line: string): void;
}

/** `feed` is the `/feed` subscriber (AgentStore.subscribe), `reload` its reload after a gap or a reset (AgentStore.onReload).
 *  The renderer's answer, or `unsupported` when it does not list `room_switch`, goes back as the receipt. */
export class CardTable {
  private readonly o: CardTableOptions;
  /** Bumped at each room event and each end of the table: an ack that comes after either changes nothing here. */
  private turn = 0;
  /** An open was sent and neither closed nor refused. */
  private table = false;
  private seat: RoomSeat | null = null;

  constructor(o: CardTableOptions) {
    this.o = o;
    o.link.on((e) => this.linkEvent(e));
  }

  readonly feed = (e: StreamEvent): void => {
    const c = feedRoom(e);
    if (c === null) return;
    const turn = ++this.turn;
    const answer = (r: CommandResult) => {
      void this.o.post('/play/blackjack/receipts', { request_id: c.requestId, seq: c.seq, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }).then(
        ({ status }) => this.o.log(`FEED room request=${c.requestId} ok=${r.ok}${r.ok ? '' : ` reason=${r.reason}`} receipt=${status}`),
        (error: unknown) => this.o.log(`FEED room request=${c.requestId} failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    if ('close' in c) {
      this.table = false;
      const closed = (r: CommandResult) => {
        answer(r);
        if (turn === this.turn) this.end();
      };
      if (!this.o.link.sendRoom({ close: true }, closed)) closed({ ok: false, reason: 'unsupported' });
      return;
    }
    if (c.open !== TABLE_ROOM) return answer({ ok: false, reason: 'unknown_room' });
    const id = this.o.character(), pkg = id === null ? null : this.o.package(id);
    if (id === null || pkg === null) return answer({ ok: false, reason: 'the card table cannot open: her character package does not open' });
    if (!pkg.has('interaction/cardtable.json')) {
      return answer({ ok: false, reason: `the card table cannot open: ${id}'s character package has no card table (interaction/cardtable.json)` });
    }
    this.table = true;
    this.seat = null;
    const opened = (r: CommandResult, ack: C3Message | null) => {
      answer(r);
      if (turn !== this.turn) return;
      if (!r.ok) {
        this.table = false;
        return;
      }
      this.seat = roomSeat(ack) ?? this.seat;
      this.o.overlay()?.start();
      const url = (path: string) => this.o.artUrl(path);
      const faces = tableFaces(this.o.art, url), shop = faces && tableShop(this.o.art, url);
      if (faces) this.o.overlay()?.faces(shop ? { ...faces, shop } : faces);
      else this.o.log('card table art missing: game-ui/cardtable/face2d.json does not read; the overlay shows no cards');
      this.push();
    };
    // The hosts read the table from her package; the dir only names it, inside her package file.
    if (!this.o.link.sendRoom({ open: join(pkg.path, 'interaction', TABLE_ROOM), station: c.station, stage: c.stage }, opened)) {
      this.table = false;
      answer({ ok: false, reason: 'unsupported' });
    }
  };

  /** agentd restarted, or its feed lost events: a table agentd no longer has a game for is closed. */
  async reload(): Promise<void> {
    if (!this.table) return;
    const turn = this.turn;
    let playing = false;
    try {
      const r = await this.o.get('/play/blackjack'), game = r.status === 200 ? r.body?.game : null;
      playing = isObject(game) && game.phase !== 'game_over';
    } catch { /* agentd is not there: no game */ }
    if (turn !== this.turn || playing) return;
    this.o.log('FEED room closed: agentd has no game at the open table');
    this.o.link.sendRoom({ close: true });
    this.leave();
  }

  /** She was hidden: the renderer drops the room with her. */
  hidden(): void {
    if (this.table || this.o.overlay()?.open) this.leave();
  }

  /** The displays changed: the overlay covers the display under her again and hears her seat in it. */
  screensChanged(): void {
    this.o.overlay()?.place();
    this.push();
  }

  private linkEvent(e: LinkEvent): void {
    if (e.kind === 'lost') {
      if (this.table || this.o.overlay()?.open) this.leave();
      return;
    }
    if (e.kind !== 'message' || !this.table) return;
    if (e.message.type === ROOM_SEAT) {
      const seat = roomSeat(e.message);
      if (seat === null) return this.o.log(`rejected type=${ROOM_SEAT} why=rects`);
      this.seat = seat;
      this.push();
    } else if (e.message.type === 'window_frame') {
      this.push();
    }
  }

  /** Her seat, from her window's points to the overlay's page. */
  private push(): void {
    const overlay = this.o.overlay(), frame = this.o.link.avatarFrame, seat = this.seat;
    if (!overlay?.open || !frame || !seat) return;
    const f = this.o.fromC3(frame), head = overlay.toPage(windowToPlacement(seat.head, f)), hand = overlay.toPage(windowToPlacement(seat.hand, f));
    if (head && hand) overlay.seat({ head, hand });
  }

  private leave(): void {
    this.turn += 1;
    this.end();
  }

  private end(): void {
    this.table = false;
    this.seat = null;
    this.o.overlay()?.close();
  }
}
