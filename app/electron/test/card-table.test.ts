// agentd's `/feed` `room` events relayed to a fake renderer as C3 `room` (src/main/commands/table.ts), each answered with one
// receipt, and the cards overlay up while she sits at the table, told her seat in its page.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { PageSession } from '../src/common/page.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';
import { CardTable, characterPackage, feedRoom, ROOM_SEAT, tableFaces, tableShop, type TablePackage } from '../src/main/commands/table.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { type EntryContent, writeLibrary } from './character-package.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const RID = '0123456789abcdef', RID2 = 'fedcba9876543210';
const event = (data: unknown) => ({ event: 'room', id: '1', data: JSON.stringify(data) });
const OPEN = { seq: 3, request_id: RID, open: 'cardtable', station: 'cards', stage: 'band' };
const CLOSE = { seq: 5, request_id: RID2, close: true };

test('a feed `room` event decodes as an open or a close; anything malformed is not one', () => {
  assert.deepEqual(feedRoom(event(OPEN)), { seq: 3, requestId: RID, open: 'cardtable', station: 'cards', stage: 'band' });
  assert.deepEqual(feedRoom(event(CLOSE)), { seq: 5, requestId: RID2, close: true });
  for (const data of [{ ...OPEN, request_id: 'r' }, { ...OPEN, seq: 1.5 }, { ...OPEN, open: '' }, { ...OPEN, station: 3 },
    { ...OPEN, stage: 'full' }, { ...OPEN, extra: 1 }, { seq: 3, request_id: RID, open: 'cardtable', station: 'cards' },
    { ...CLOSE, close: false }, { ...CLOSE, open: 'cardtable' }, { seq: 5, request_id: RID2 }]) {
    assert.equal(feedRoom(event(data)), null, JSON.stringify(data));
  }
  assert.equal(feedRoom({ event: 'station', data: JSON.stringify(OPEN) }), null);
  assert.equal(feedRoom({ event: 'room', data: '{' }), null);
});

type Handler = (...args: never[]) => void;

function fakeWindow(calls: string[]) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const win = {
    webContents: { id: 61, isDestroyed: () => false, send: () => {}, on: () => {} },
    on: (_name: string, _fn: Handler) => {},
    isDestroyed: () => false,
    loadURL: async () => {},
    showInactive: () => calls.push('showInactive'),
    focus: () => {},
    setFocusable: () => {},
    setIgnoreMouseEvents: () => {},
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => {
      bounds = b;
      calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`);
    },
    destroy: () => calls.push('destroy'),
  };
  return win as unknown as BrowserWindow;
}

/** Her window at (200, 100) 800x250 in C3 (macOS points, y up), drawn at 2 device pixels per point. */
const FRAME = { x: 200, y: 100, w: 800, h: 250 };
const SEAT = { head: { x: 400, y: 40, width: 60, height: 70 }, hand: { x: 300, y: 180, width: 200, height: 40 } };
/** SEAT in the page of an overlay over the visible frame (0, 0) 1440x875 at 2 placement units per CSS px. */
const SEAT_PAGE = { head: { x: 300, y: 282.5, width: 30, height: 35 }, hand: { x: 250, y: 352.5, width: 100, height: 20 } };

/** Her package's entries beside character.json; the card table is interaction/cardtable.json. */
const TABLE = { 'interaction/cardtable.json': { schema: 'endfield-cardtable/v1' } };

/** A link with a fake renderer listing `capabilities`, the cards overlay over fake windows and a CardTable on a fake agentd,
 *  her (aster's) package in a library holding `entries`. */
async function withTable(capabilities: string[], body: (t: {
  a: FakeAvatar; pkgFile: string; table: CardTable; overlay: CardsOverlayWindow; posted: [string, unknown][]; log: string[]; calls: string[];
  pushed: unknown[]; subscribe(): void; subscribeFaces(): void; setVisible(v: Rect): void; setGame(g: unknown): void;
}) => Promise<void>, entries: Record<string, EntryContent> = TABLE): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tbl-')), library = join(dir, 'library'), log: string[] = [];
  const catalog = writeLibrary(library, [{ id: 'aster', entries: { 'character.json': { id: 'aster' }, ...entries } }]);
  const pkgFile = join(library, 'packages', 'aster', '1.0.0.acchar');
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }),
    log: (l) => log.push(l), offers: ['room_switch'] });
  let main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const calls: string[] = [], pushed: unknown[] = [], posted: [string, unknown][] = [];
  const overlay = new CardsOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/cards', makeWindow: () => fakeWindow(calls),
    // Main screen 900 high, y down, 2 placement units per DIP.
    toDip: (r) => ({ x: r.x / 2, y: (900 - (r.y + r.h)) / 2, width: r.w / 2, height: r.h / 2 }),
    fromC3: (b) => b, cursor: () => ({ x: -1, y: -1 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [main], figure: () => null,
  });
  let game: unknown = { phase: 'player_turn' };
  const table = new CardTable({ link, overlay: () => overlay, character: () => link.currentCharacter,
    package: (id) => characterPackage(catalog, id), artUrl: (id, path) => `agentic-complex-ui://app/characters/${id}/interaction/${path}`,
    fromC3: (b) => b, post: async (path, b) => { posted.push([path, b]); return { status: 200 }; },
    get: async () => ({ status: 200, body: { game } }), log: (l) => log.push(l) });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', ...capabilities] });
    a.send({ type: 'window_frame', frame: FRAME, window_number: 7, scale: 2 });
    assert.ok(await until(2, () => link.avatarFrame !== null), log.join('\n'));
    const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
    await body({ a, pkgFile, table, overlay, posted, log, calls, pushed,
      subscribe: () => { ops.get('cards.onSeat')!([1], page); },
      subscribeFaces: () => { ops.get('cards.onFaces')!([2], page); },
      setVisible: (v) => { main = { ...main, visibleFrame: v }; },
      setGame: (g) => { game = g; } });
  } finally {
    overlay.stop();
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Acks the renderer's last `room` with `extra` once it has one more than `seen`. */
async function ackRoom(a: FakeAvatar, seen: number, extra: Record<string, unknown> = {}) {
  assert.ok(await until(2, () => a.got.filter((m) => m.type === 'room').length > seen), a.types().join(','));
  const m = a.last('room')!;
  a.send({ type: 'ack', req: m.req, ok: true, ...extra });
  return m;
}

test('start: C3 room open with a dir in her package ending in cardtable, the receipt once she sits, the overlay up with her seat in its page; leave closes both', async () => {
  await withTable(['room_switch'], async ({ a, pkgFile, table, overlay, posted, calls, pushed, subscribe }) => {
    table.feed(event(OPEN));
    const open = await ackRoom(a, 0, SEAT);
    assert.equal(posted.length, 0, 'no receipt before the ack');
    const { req: _req, ...line } = open;
    assert.deepEqual(line, { v: 1, type: 'room', open: join(pkgFile, 'interaction', 'cardtable'), station: 'cards', stage: 'band' });
    assert.ok(await until(2, () => posted.length === 1));
    assert.deepEqual(posted, [['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: true }]]);
    assert.equal(overlay.open, true);
    assert.ok(calls.includes('bounds 0,12.5 720x437.5'), calls.join(' | '));
    subscribe();
    assert.deepEqual(pushed, [SEAT_PAGE]);

    // The renderer's camera moved: her seat again.
    a.send({ type: ROOM_SEAT, head: { ...SEAT.head, x: 420 }, hand: SEAT.hand });
    assert.ok(await until(2, () => pushed.length === 2));
    assert.deepEqual(pushed[1], { ...SEAT_PAGE, head: { ...SEAT_PAGE.head, x: 310 } });

    table.feed(event(CLOSE));
    const close = await ackRoom(a, 1);
    assert.deepEqual({ ...close, req: 0 }, { v: 1, type: 'room', close: true, req: 0 });
    assert.ok(await until(2, () => posted.length === 2));
    assert.deepEqual(posted[1], ['/play/blackjack/receipts', { request_id: RID2, seq: 5, ok: true }]);
    assert.equal(overlay.open, false);
    assert.equal(calls.at(-1), 'destroy');
  });
});

test('a renderer without room_switch gets nothing; agentd hears unsupported and no overlay opens', async () => {
  await withTable([], async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => posted.length === 1));
    assert.deepEqual(posted, [['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason: 'unsupported' }]]);
    await sleep(50);
    assert.ok(!a.types().includes('room'));
    assert.equal(overlay.open, false);
  });
});

test('a room other than the card table is refused as unknown_room; a refused open leaves the overlay down', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted }) => {
    table.feed(event({ ...OPEN, open: 'nowhere' }));
    assert.ok(await until(2, () => posted.length === 1));
    assert.deepEqual(posted[0], ['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason: 'unknown_room' }]);
    table.feed(event(OPEN));
    assert.ok(await until(2, () => a.types().includes('room')));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    assert.ok(await until(2, () => posted.length === 2));
    assert.deepEqual(posted[1], ['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason: 'busy' }]);
    assert.equal(overlay.open, false);
  });
});

test('her package without interaction/cardtable.json: no C3 room, and the receipt says the table cannot open for her', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, log }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => posted.length === 1));
    const reason = 'the card table cannot open: aster\'s character package has no card table (interaction/cardtable.json)';
    assert.deepEqual(posted[0], ['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason }]);
    assert.ok(await until(2, () => log.some((l) => l.includes(reason))), log.join('\n'));
    assert.ok(!a.types().includes('room'));
    assert.equal(overlay.open, false);
  }, {});
});

test('a display change while open covers the display again and pushes her seat in the new page', async () => {
  await withTable(['room_switch'], async ({ a, table, calls, pushed, subscribe, setVisible }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => pushed.length === 0 && calls.includes('showInactive')));
    subscribe();
    // The Dock moved to the left: the visible frame starts 100 units in.
    setVisible({ x: 100, y: 0, w: 1340, h: 875 });
    table.screensChanged();
    assert.equal(calls.at(-1), 'bounds 50,12.5 670x437.5');
    assert.deepEqual(pushed, [SEAT_PAGE, { head: { ...SEAT_PAGE.head, x: 250 }, hand: { ...SEAT_PAGE.hand, x: 200 } }]);
    // Her window moved: the seat follows it.
    a.send({ type: 'window_frame', frame: { ...FRAME, x: 300 }, window_number: 7, scale: 2 });
    assert.ok(await until(2, () => pushed.length === 3));
    assert.deepEqual(pushed[2], { head: { ...SEAT_PAGE.head, x: 300 }, hand: { ...SEAT_PAGE.hand, x: 250 } });
  });
});

test('agentd back without a game at the open table: C3 room close and the overlay down; with the game still on, nothing', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, setGame }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    await table.reload();
    assert.equal(overlay.open, true);
    assert.equal(a.got.filter((m) => m.type === 'room').length, 1);
    setGame(null);
    await table.reload();
    assert.equal(overlay.open, false);
    assert.ok(await until(2, () => a.got.filter((m) => m.type === 'room').length === 2));
    assert.equal(a.last('room')!.close, true);
    // That close answers no event of agentd's.
    await sleep(50);
    assert.equal(posted.length, 1);
  });
});

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'] as const;
const RED = [0.949, 0.09, 0.475, 1], BLACK = [0.08, 0.08, 0.1, 1];
const RANKS = Array.from({ length: 13 }, (_, i) => String(i + 1));
const pad = (r: string) => r.padStart(2, '0');
/** interaction/cards.json `face2d` as charbuild writes it: paths under interaction/. */
const FACE2D = {
  size: [206, 288], pixels: [412, 576], face: 'cardtable/cards/2d/t_card_face_01_d.png', back: 'cardtable/cards/2d/t_card_back_01_d.png',
  rank: Object.fromEntries(RANKS.map((r) => [r, `cardtable/cards/2d/t_card_rank_${pad(r)}_d.png`])),
  suit: Object.fromEntries(SUITS.map((s) => [s, Object.fromEntries(RANKS.map((r) => [r, `cardtable/cards/2d/t_card_suit_${s}${Number(r) > 10 ? `_${r}` : ''}_d.png`]))])),
  rank_color: { spades: BLACK, hearts: RED, diamonds: RED, clubs: BLACK },
};
const URL_OF = (path: string) => `agentic-complex-ui://app/characters/aster/interaction/${path}`;
/** FACE2D as the page hears it. */
const FACES = {
  size: [206, 288], face: URL_OF(FACE2D.face), back: URL_OF(FACE2D.back),
  rank: Object.fromEntries(Object.entries(FACE2D.rank).map(([r, p]) => [r, URL_OF(p)])),
  suit: Object.fromEntries(Object.entries(FACE2D.suit).map(([s, by]) => [s, Object.fromEntries(Object.entries(by).map(([r, p]) => [r, URL_OF(p)]))])),
  rankColor: FACE2D.rank_color,
};

/** A package holding `files` (entry name → text). */
const packageOf = (files: Record<string, string>): TablePackage => ({
  path: '/library/packages/aster/1.0.0.acchar', has: (name) => name in files,
  read: (name) => {
    if (!(name in files)) throw new Error(`missing entry: ${name}`);
    return Buffer.from(files[name]!);
  },
});
const cards = (doc: unknown) => packageOf({ 'interaction/cards.json': JSON.stringify(doc) });

test('her package\'s interaction/cards.json `face2d` reads as the page\'s card art; one with a part that does not read gives none', () => {
  assert.equal(tableFaces(packageOf({}), URL_OF), null, 'no cards.json');
  assert.equal(tableFaces(cards({ mesh: 'm002' }), URL_OF), null, 'no face2d');
  assert.deepEqual(tableFaces(cards({ mesh: 'm002', face2d: FACE2D }), URL_OF), FACES);
  const { 13: _k, ...twelve } = FACE2D.rank;
  for (const bad of [{ ...FACE2D, face: '../cardtable.json' }, { ...FACE2D, back: 'cardtable/cards/2d/back.png?x' },
    { ...FACE2D, face: 'cards/2d/t_card_face_01_d.png' }, { ...FACE2D, rank: twelve },
    { ...FACE2D, suit: { ...FACE2D.suit, clubs: undefined } }, { ...FACE2D, rank_color: { ...FACE2D.rank_color, hearts: [1, 0, 0] } },
    { ...FACE2D, size: [206, 0] }]) {
    assert.equal(tableFaces(cards({ face2d: bad }), URL_OF), null, JSON.stringify(bad).slice(0, 120));
  }
  assert.equal(tableFaces(packageOf({ 'interaction/cards.json': '{' }), URL_OF), null, 'not JSON');
});

/** A `face2d.styles` entry as charbuild writes it: the 2D style material's front and back properties. */
const style = (front: string, back: string, tint?: number[]) => ({
  front: { material: 'front', properties: { _BaseColorMap: { png: front }, ...(tint && { _BaseColor: tint }) } },
  back: { material: 'back', properties: { _BaseColorMap: { png: back } } },
});

test('face2d `styles` adds each enhanced look whose back reads: its base map tinted, the plain face where the map is a rank image', () => {
  const styles = {
    colorful: style('cardtable/cards/2d/t_card_noise_02_d.png', 'cardtable/cards/2d/t_card_back_03_d.png', [0.892, 0.851, 1, 1]),
    gold: style('cardtable/cards/2d/t_card_noise_04_d.png', 'cardtable/cards/2d/t_card_back_03_d.png'),
    rewind: style(FACE2D.rank['1'], 'cardtable/cards/2d/t_card_back_02_d.png', [0.8, 0.8, 0.8, 1]),
    kingdom: style('cardtable/cards/2d/t_card_noise_02_d.png', '../back.png'),
    plain: style('cardtable/cards/2d/t_card_noise_02_d.png', 'cardtable/cards/2d/t_card_back_03_d.png'),
  };
  assert.deepEqual(tableFaces(cards({ face2d: { ...FACE2D, styles } }), URL_OF), { ...FACES, enh: {
    colorful: { face: URL_OF('cardtable/cards/2d/t_card_noise_02_d.png'), back: URL_OF('cardtable/cards/2d/t_card_back_03_d.png'), tint: [0.892, 0.851, 1, 1] },
    gold: { face: URL_OF('cardtable/cards/2d/t_card_noise_04_d.png'), back: URL_OF('cardtable/cards/2d/t_card_back_03_d.png'), tint: [1, 1, 1, 1] },
    rewind: { face: FACES.face, back: URL_OF('cardtable/cards/2d/t_card_back_02_d.png'), tint: [0.8, 0.8, 0.8, 1] },
  } });
  assert.deepEqual(tableFaces(cards({ face2d: { ...FACE2D, styles: { kingdom: styles.kingdom } } }), URL_OF), FACES, 'no look reads: no enh');
});

/** interaction/cardtable/shop/catalogue.json as charbuild writes it (synthetic words). */
const CATALOGUE = {
  relics: [
    { id: 'R1', name: 'Relic one', description: 'Cap up', icon: 'cardtable/shop/icons/r1.png', slots: 1, extra: false },
    { id: 'R2', name: 'Relic two', description: 'Free slot', icon: '../cardtable.json', slots: 0, extra: true },
    { id: 'R3', name: null, description: 'no name' },
  ],
  goods: [{ id: 'PackA', kind: 'pack', name: 'Pack A', description: 'Three cards', icon: 'cardtable/shop/icons/pack_a.png' },
    { id: 'Pool', kind: 'relic', name: null, description: null, icon: null }],
  enhances: [{ id: 'gold', name: 'Gold', description: 'Pays', icon: 'cardtable/shop/icons/gold.png' }, { id: 'shiny', name: 'Shiny', description: '' }],
  effect_types: { 1: { type: 'cap', text: 'Cap %s', icon: 'cardtable/shop/icons/cap.png' }, 4: { type: 'gold', icon: 'cardtable/cards/2d/x.png' },
    5: { type: 'old', icon: 'shop/icons/old.png' }, 6: { type: null, icon: 'cardtable/shop/icons/pick.png' } },
};
const catalogue = (text: string) => packageOf({ 'interaction/cardtable/shop/catalogue.json': text });

test('her package\'s interaction/cardtable/shop/catalogue.json reads as the page\'s shop catalogue with icon URLs; none without one', () => {
  assert.equal(tableShop(packageOf({}), URL_OF), null, 'no catalogue');
  assert.equal(tableShop(catalogue('[1]'), URL_OF), null, 'not an object');
  assert.deepEqual(tableShop(catalogue(JSON.stringify(CATALOGUE)), URL_OF), {
    relics: {
      R1: { name: 'Relic one', desc: 'Cap up', icon: URL_OF('cardtable/shop/icons/r1.png'), extra: false },
      R2: { name: 'Relic two', desc: 'Free slot', icon: null, extra: true },
    },
    goods: { PackA: { name: 'Pack A', desc: 'Three cards', icon: URL_OF('cardtable/shop/icons/pack_a.png') } },
    enhances: { gold: { name: 'Gold', desc: 'Pays', icon: URL_OF('cardtable/shop/icons/gold.png') } },
    effects: { cap: URL_OF('cardtable/shop/icons/cap.png') },
    report: null,
  });
  assert.deepEqual(tableShop(catalogue('{}'), URL_OF), { relics: {}, goods: {}, enhances: {}, effects: {}, report: null });
});

test('the open hands the overlay the shop catalogue with the card art; a package without card art sends neither', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, pushed, subscribeFaces }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    subscribeFaces();
    assert.deepEqual(pushed, [{ ...FACES, shop: { relics: { R1: { name: 'Relic one', desc: 'Cap up', icon: URL_OF('cardtable/shop/icons/r1.png'), extra: false } },
      goods: {}, enhances: {}, effects: {}, report: null } }]);
  }, { ...TABLE, 'interaction/cards.json': { mesh: 'm002', face2d: FACE2D },
    'interaction/cardtable/shop/catalogue.json': { relics: [CATALOGUE.relics[0]] } });
  await withTable(['room_switch'], async ({ a, table, overlay, pushed, subscribeFaces }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    subscribeFaces();
    assert.deepEqual(pushed, []);
  }, { ...TABLE, 'interaction/cardtable/shop/catalogue.json': CATALOGUE });
});

test('the open tells the overlay her package\'s card art under characters/<id>/interaction/, replayed to a page that subscribes later', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, pushed, subscribeFaces }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    subscribeFaces();
    assert.deepEqual(pushed, [FACES]);
  }, { ...TABLE, 'interaction/cards.json': { mesh: 'm002', face2d: FACE2D } });
});

test('hiding her or losing the renderer takes the overlay down; the next open shows no old seat', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, pushed, subscribe }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    table.hidden();
    assert.equal(overlay.open, false);

    table.feed(event({ ...OPEN, seq: 7 }));
    await ackRoom(a, 1);
    assert.ok(await until(2, () => overlay.open));
    subscribe();
    assert.deepEqual(pushed, [], 'the last table\'s seat is not replayed');
    a.close();
    assert.ok(await until(2, () => !overlay.open));
  });
});
