// agentd's `/feed` `room` events relayed to a fake renderer as C3 `room` (src/main/commands/table.ts), each answered with one
// receipt, and the cards overlay up while she sits at the table, told her seat in its page.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { PageSession } from '../src/common/page.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';
import { CardTable, feedRoom, propsPackage, ROOM_SEAT } from '../src/main/commands/table.ts';
import { HostLink } from '../src/main/renderer/link.ts';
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

/** A link with a fake renderer listing `capabilities`, the cards overlay over fake windows and a CardTable on a fake agentd,
 *  the props package file `propsFile` there unless `props` is false. */
async function withTable(capabilities: string[], body: (t: {
  a: FakeAvatar; propsFile: string; table: CardTable; overlay: CardsOverlayWindow; posted: [string, unknown][]; log: string[]; calls: string[];
  notified: string[];
  pushed: unknown[]; subscribe(): void; setVisible(v: Rect): void; setGame(g: unknown): void;
  addScreen(s: ScreenInfo): void; setFigure(f: Rect | null): void;
}) => Promise<void>, props = true): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tbl-')), log: string[] = [], notified: string[] = [];
  const propsFile = join(dir, 'props', 'cardtable.acchar');
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }),
    log: (l) => log.push(l), offers: ['room_switch'] });
  let main: ScreenInfo = { id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } };
  const others: ScreenInfo[] = [];
  let figure: Rect | null = null;
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const calls: string[] = [], pushed: unknown[] = [], posted: [string, unknown][] = [];
  const overlay = new CardsOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/cards', makeWindow: () => fakeWindow(calls),
    // Main screen 900 high, y down, 2 placement units per DIP.
    toDip: (r) => ({ x: r.x / 2, y: (900 - (r.y + r.h)) / 2, width: r.w / 2, height: r.h / 2 }),
    fromC3: (b) => b, cursor: () => ({ x: -1, y: -1 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [main, ...others], figure: () => figure,
  });
  let game: unknown = { phase: 'player_turn' };
  const table = new CardTable({ link, overlay: () => overlay, character: () => link.currentCharacter,
    props: () => (props ? propsFile : null),
    fromC3: (b) => b, post: async (path, b) => { posted.push([path, b]); return { status: 200 }; },
    get: async () => ({ status: 200, body: { game } }), log: (l) => log.push(l), notify: (t) => notified.push(t), retryMs: 20 });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', ...capabilities] });
    a.send({ type: 'window_frame', frame: FRAME, window_number: 7, scale: 2 });
    assert.ok(await until(2, () => link.avatarFrame !== null), log.join('\n'));
    const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
    await body({ a, propsFile, table, overlay, posted, log, calls, notified, pushed,
      subscribe: () => { ops.get('cards.onSeat')!([1], page); },
      setVisible: (v) => { main = { ...main, visibleFrame: v }; },
      setGame: (g) => { game = g; },
      addScreen: (s) => { others.push(s); }, setFigure: (f) => { figure = f; } });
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

test('start: C3 room open with a dir in the props package ending in cardtable, the receipt once she sits, the overlay up with her seat in its page; leave closes both', async () => {
  await withTable(['room_switch'], async ({ a, propsFile, table, overlay, posted, calls, notified, pushed, subscribe }) => {
    table.feed(event(OPEN));
    const open = await ackRoom(a, 0, SEAT);
    assert.equal(posted.length, 0, 'no receipt before the ack');
    const { req: _req, ...line } = open;
    assert.deepEqual(line, { v: 1, type: 'room', open: join(propsFile, 'interaction', 'cardtable'), station: 'cards', stage: 'band' });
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
    assert.deepEqual(notified, [], 'an open that went through tells the user nothing');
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

test('without the props package: no C3 room, the receipt says the table cannot open, and the user is told once', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, log, notified }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => posted.length === 1));
    const reason = 'the card table cannot open: the app has no card table props package (cardtable.acchar)';
    assert.deepEqual(posted[0], ['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason }]);
    assert.ok(await until(2, () => log.some((l) => l.includes(reason))), log.join('\n'));
    assert.ok(!a.types().includes('room'));
    assert.equal(overlay.open, false);
    assert.deepEqual(notified, ['牌桌没能打开']);
  }, false);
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

test('the final results stay up after the game\'s last close until she leaves', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, setGame }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    setGame({ phase: 'game_over' });
    table.feed(event(CLOSE));
    const close = await ackRoom(a, 1);
    assert.equal(close.close, true);
    assert.ok(await until(2, () => posted.length === 2));
    assert.deepEqual(posted[1], ['/play/blackjack/receipts', { request_id: RID2, seq: 5, ok: true }]);
    await sleep(50);
    assert.equal(overlay.open, true);
    // agentd still has the finished game: nothing closes.
    await table.reload();
    assert.equal(overlay.open, true);
    table.feed({ event: 'blackjack', id: '9', data: JSON.stringify({ cause: 'leave', game: null }) });
    assert.equal(overlay.open, false);
    assert.equal(rooms(a), 2);
  });
});

test('final results kept up close once agentd has no game at all', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, setGame }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    setGame({ phase: 'game_over' });
    table.feed(event(CLOSE));
    await ackRoom(a, 1);
    await sleep(50);
    assert.equal(overlay.open, true);
    setGame(null);
    await table.reload();
    assert.equal(overlay.open, false);
  });
});

test('a close while agentd\'s game is not over, or without a game, takes the overlay down', async () => {
  for (const game of [{ phase: 'player_turn' }, null]) {
    await withTable(['room_switch'], async ({ a, table, overlay, posted, setGame }) => {
      table.feed(event(OPEN));
      await ackRoom(a, 0, SEAT);
      assert.ok(await until(2, () => overlay.open));
      setGame(game);
      table.feed(event(CLOSE));
      await ackRoom(a, 1);
      assert.ok(await until(2, () => posted.length === 2 && !overlay.open), JSON.stringify(game));
    });
  }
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

const rooms = (a: FakeAvatar) => a.got.filter((m) => m.type === 'room').length;

test('an open the renderer refuses while the last table still closes leaves no overlay up once that close is answered', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    table.feed(event(CLOSE));
    assert.ok(await until(2, () => rooms(a) === 2));
    const close = a.last('room')!;
    table.feed(event({ ...OPEN, seq: 7 }));
    assert.ok(await until(2, () => rooms(a) === 3));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    a.send({ type: 'ack', req: close.req, ok: true });
    assert.ok(await until(2, () => posted.length === 3));
    assert.equal(overlay.open, false);
  });
});

test('a close the renderer refuses as busy is sent again; the overlay goes down and agentd hears once it took effect', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    table.feed(event(CLOSE));
    assert.ok(await until(2, () => rooms(a) === 2));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    assert.ok(await until(2, () => rooms(a) === 3), a.types().join(','));
    assert.equal(overlay.open, true);
    assert.equal(posted.length, 1);
    assert.equal(a.last('room')!.close, true);
    a.send({ type: 'ack', req: a.last('room')!.req, ok: true });
    assert.ok(await until(2, () => posted.length === 2));
    assert.deepEqual(posted[1], ['/play/blackjack/receipts', { request_id: RID2, seq: 5, ok: true }]);
    assert.equal(overlay.open, false);
    await sleep(80);
    assert.equal(rooms(a), 3);
    assert.equal(posted.length, 2);
  });
});

test('losing the renderer at the open table tells agentd she left it', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open && posted.length === 1));
    a.close();
    assert.ok(await until(2, () => posted.some(([path]) => path === '/play/blackjack/leave')), JSON.stringify(posted));
    assert.deepEqual(posted.find(([path]) => path === '/play/blackjack/leave'), ['/play/blackjack/leave', {}]);
    assert.equal(overlay.open, false);
  });
});

test('her window moved onto another display mid-game: the overlay covers that display', async () => {
  await withTable(['room_switch'], async ({ a, table, calls, addScreen, setFigure }) => {
    addScreen({ id: 2, frame: { x: 1440, y: 0, w: 1920, h: 1080 }, visibleFrame: { x: 1440, y: 0, w: 1920, h: 1050 } });
    setFigure(FRAME);
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => calls.includes('showInactive')));
    setFigure({ ...FRAME, x: 1700 });
    a.send({ type: 'window_frame', frame: { ...FRAME, x: 1700 }, window_number: 7, scale: 2 });
    assert.ok(await until(2, () => calls.includes('bounds 720,-75 960x525')), calls.join(' | '));
  });
});

test('the props package: the packaged app\'s props.cardtable component, else AAC_PROPS, else the checkout\'s .local/props; null without the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'props-'));
  try {
    const resources = join(dir, 'Resources'), repo = join(dir, 'repo'), own = join(dir, 'own.acchar');
    const bundled = join(resources, 'components', 'props.cardtable', 'payload', 'cardtable.acchar');
    const local = join(repo, '.local', 'props', 'cardtable.acchar');
    const find = (contents: string | null, env: Record<string, string> = {}) => propsPackage({ contents, resources, repo, env });
    assert.equal(find('/C'), null);
    assert.equal(find(null), null);
    for (const file of [bundled, local, own]) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'zip');
    }
    assert.equal(find('/C', { AAC_PROPS: own }), bundled);
    assert.equal(find(null), local);
    assert.equal(find(null, { AAC_PROPS: own }), own);
    assert.equal(find(null, { AAC_PROPS: join(dir, 'none.acchar') }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
