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
import { CardTable, ROOM_SEAT } from '../src/main/commands/table.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const RID = '0123456789abcdef', RID2 = 'fedcba9876543210';
const event = (data: unknown) => ({ event: 'room', id: '1', data: JSON.stringify(data) });
const OPEN = { seq: 3, request_id: RID, open: 'cardtable', station: 'cards', stage: 'band' };
const CLOSE = { seq: 5, request_id: RID2, close: true };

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
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }),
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

test('without the props package: no C3 room, the receipt says the table cannot open, and the user is told once', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, log, notified }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => posted.length === 1));
    const reason = 'the card table cannot open: the app has no card table props package (cardtable.acchar)';
    assert.deepEqual(posted[0], ['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: false, reason }]);
    assert.ok(await until(2, () => log.some((l) => l.includes(reason))), log.join('\n'));
    assert.ok(!a.types().includes('room'));
    assert.equal(overlay.open, false);
    assert.deepEqual(notified, ['牌桌没能打开：应用里没有牌桌素材']);
  }, false);
});

test('an open the renderer refuses as busy: the overlay stays down and the user is told why', async () => {
  await withTable(['room_switch'], async ({ a, table, overlay, posted, notified }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => a.got.some((m) => m.type === 'room')), a.types().join(','));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    assert.ok(await until(2, () => posted.length === 1));
    assert.equal(overlay.open, false);
    assert.deepEqual(notified, ['牌桌没能打开：角色画面正忙，请稍后再试']);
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
