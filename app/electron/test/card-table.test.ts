import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PageSession } from '../src/common/page.ts';
import { CardsOverlayWindow } from '../src/main/cards-overlay.ts';
import { CardTable } from '../src/main/commands/table.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { fakeWindow } from './fake-window.ts';
import { sleep, until } from './wait.ts';

const RID = '0123456789abcdef', RID2 = 'fedcba9876543210';
const event = (data: unknown) => ({ event: 'room', id: '1', data: JSON.stringify(data) });
const OPEN = { seq: 3, request_id: RID, open: true };
const CLOSE = { seq: 5, request_id: RID2, close: true };
/** agentd tells the end of the game before it closes the room. */
const LEFT = { event: 'blackjack', id: '2', data: JSON.stringify({ cause: 'leave', game: null }) };

/** Her window at (200, 100) 800x250 in C3 (macOS points, y up), drawn at 2 device pixels per point. */
const FRAME = { x: 200, y: 100, w: 800, h: 250 };
const SEAT = { head: { x: 400, y: 40, width: 60, height: 70 }, hand: { x: 300, y: 180, width: 200, height: 40 } };
/** SEAT in the page of an overlay over the visible frame (0, 0) 1440x875 at 2 placement units per CSS px. */
const SEAT_PAGE = { head: { x: 300, y: 282.5, width: 30, height: 35 }, hand: { x: 250, y: 352.5, width: 100, height: 20 } };

/** A link with a fake renderer, the cards overlay over fake windows and a CardTable on a fake agentd. */
async function withTable(body: (t: {
  a: FakeAvatar; follows: { live: boolean }; table: CardTable; overlay: CardsOverlayWindow; posted: [string, unknown][]; log: string[]; calls: string[];
  notified: string[]; seats: unknown[];
  pushed: unknown[]; subscribe(): void; setGame(g: unknown): void;
}) => Promise<void>, props: string | null = '/props/cardtable.acchar'): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tbl-')), log: string[] = [], notified: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }),
    log: (l) => log.push(l) });
  let ops: ReadonlyMap<string, (args: unknown[], page: PageSession) => unknown> = new Map();
  const calls: string[] = [], pushed: unknown[] = [], posted: [string, unknown][] = [];
  const overlay = new CardsOverlayWindow({
    url: 'agentic-complex-ui://app/stack.html#/cards', makeWindow: () => fakeWindow(61, calls).win,
    // Main screen 900 high, y down, 2 placement units per DIP.
    toDip: (r) => ({ x: r.x / 2, y: (900 - (r.y + r.h)) / 2, width: r.w / 2, height: r.h / 2 }),
    fromC3: (b) => b, cursor: () => ({ x: -1, y: -1 }),
    register: (_c, _p, m) => { ops = m; }, unregister: () => {}, baseOps: new Map(),
    screens: () => [{ id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 }, visibleFrame: { x: 0, y: 0, w: 1440, h: 875 } }], figure: () => null,
  });
  let game: unknown = { phase: 'player_turn' };
  const seats: unknown[] = [], follows = { live: true };
  const table = new CardTable({ link, endFollow: () => { follows.live = false; }, overlay: () => overlay, character: () => link.currentCharacter,
    guests: { sync: (g, actions) => seats.push([g.guests, actions]), stop: async () => { seats.length = 0; } },
    props: () => props, needProps: () => { notified.push('needProps'); }, fromC3: (b) => b, post: async (path, b) => { posted.push([path, b]); return { status: 200 }; },
    get: async () => ({ status: game === undefined ? 500 : 200, body: { game } }), log: (l) => log.push(l), notify: (t) => notified.push(t) });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: [] });
    a.send({ type: 'window_frame', frame: FRAME, window_number: 7, scale: 2 });
    assert.ok(await until(2, () => link.avatarFrame !== null), log.join('\n'));
    const page = new PageSession((_sub, _stream, _kind, payload) => { if (payload) pushed.push(JSON.parse(payload.data)); });
    await body({ a, follows, table, overlay, posted, log, calls, notified, pushed, seats,
      subscribe: () => { ops.get('cards.onSeat')!([1], page); },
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

test('start: the overlay up while she still sits down, her seat in its page and the receipt once she has; leave closes both', async () => {
  await withTable(async ({ a, follows, table, overlay, posted, calls, notified, pushed, subscribe, seats }) => {
    table.feed(event(OPEN));
    assert.equal(overlay.open, true, 'the choice of games shows at once');
    assert.equal(follows.live, false, 'she cannot follow a video and sit down');
    subscribe();
    assert.ok(await until(2, () => rooms(a) === 1));
    assert.deepEqual([posted, pushed], [[], []], 'agentd and the page hear nothing before the ack');
    const open = await ackRoom(a, 0, SEAT);
    const { req: _req, ...line } = open;
    assert.deepEqual(line, { v: 1, type: 'room', open: true, landlord: false });
    assert.ok(await until(2, () => posted.length === 1));
    assert.deepEqual(posted, [['/play/blackjack/receipts', { request_id: RID, seq: 3, ok: true }]]);
    assert.equal(overlay.open, true);
    assert.ok(calls.includes('bounds 0,12.5 720x437.5'), calls.join(' | '));
    assert.deepEqual(pushed, [SEAT_PAGE]);

    // The renderer's camera moved: her seat again.
    a.send({ type: 'room_seat', head: { ...SEAT.head, x: 420 }, hand: SEAT.hand });
    assert.ok(await until(2, () => pushed.length === 2));
    assert.deepEqual(pushed[1], { ...SEAT_PAGE, head: { ...SEAT_PAGE.head, x: 310 } });

    const deal = { ...LEFT, data: JSON.stringify({ game: { guests: [null, 'guest'] }, guest_actions: [null, 'wave'] }) };
    table.feed(deal);
    assert.deepEqual(seats, [[[null, 'guest'], [null, 'wave']]]);
    table.feed(LEFT);
    table.feed(deal);
    assert.deepEqual(seats, [], 'a late deal cannot bring back a guest after leaving');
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

test('Dou Dizhu picked at the open table moves her to its seat once, twenty-one back, and the lobby moves nobody', async () => {
  await withTable(async ({ a, table, overlay, pushed, subscribe }) => {
    const game = (mode: string) => table.feed({ ...LEFT, data: JSON.stringify({ game: { mode, guests: ['guest'] } }) });
    const rooms = () => a.got.filter((m) => m.type === 'room').map((m) => m.landlord);
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    subscribe();
    game('lobby');
    game('landlord');
    assert.ok(await until(2, () => rooms().length === 2));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    await ackRoom(a, 2, { ...SEAT, head: { ...SEAT.head, x: 420 } });
    assert.ok(await until(2, () => pushed.length === 2));
    game('landlord');
    game('lobby');
    game('blackjack');
    await ackRoom(a, 3, SEAT);
    assert.deepEqual(rooms(), [false, true, true, false]);
  });
});

test('an open the renderer refuses as busy: the overlay goes and the user is told why', async () => {
  await withTable(async ({ a, table, overlay, posted, notified }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => a.got.some((m) => m.type === 'room')), a.types().join(','));
    a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    assert.ok(await until(2, () => posted.length === 1));
    assert.equal(overlay.open, false, 'nothing is left of a table that did not open');
    assert.deepEqual(notified, ['牌桌没能打开：角色画面正忙，请稍后再试']);
  });
});

test('an open without the table\'s art asks to download it instead of only saying so', async () => {
  await withTable(async ({ follows, table, overlay, posted, notified }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => posted.length === 1));
    assert.equal((posted[0]![1] as { ok: boolean }).ok, false);
    assert.equal(follows.live, true, 'no table, so she goes on with the video');
    assert.equal(overlay.open, false);
    assert.deepEqual(notified, ['needProps']);
  }, null);
});

test('agentd back without a game at the open table: C3 room close and the overlay down; with the game still on, nothing', async () => {
  await withTable(async ({ a, table, overlay, posted, setGame }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    await table.reload();
    assert.equal(overlay.open, true);
    assert.equal(a.got.filter((m) => m.type === 'room').length, 1);
    setGame({ phase: 'game_over' });
    await table.reload();
    assert.deepEqual([overlay.open, rooms(a)], [true, 1], 'the results keep her at the table');
    setGame(undefined);
    await table.reload();
    assert.deepEqual([overlay.open, rooms(a)], [true, 1], 'an answer that failed says nothing of the game');
    setGame(null);
    assert.ok(await until(4, () => !overlay.open), 'and it is asked again');
    assert.ok(await until(2, () => a.got.filter((m) => m.type === 'room').length === 2));
    assert.equal(a.last('room')!.close, true);
    // That close answers no event of agentd's.
    await sleep(50);
    assert.equal(posted.length, 1);
  });
});

test('hiding her or losing the renderer takes the overlay down; the next open shows no old seat', async () => {
  await withTable(async ({ a, table, overlay, pushed, subscribe }) => {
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

test('left while the table still fades in: the close the renderer refuses as busy is sent until it takes, and agentd hears then', async () => {
  await withTable(async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => rooms(a) === 1));
    table.feed(LEFT);
    table.feed(event(CLOSE));
    assert.equal(overlay.open, false);
    const began = Date.now();
    // Both fades and the wait for her textures between them.
    for (let sent = 2; Date.now() - began < 2200; sent += 1) {
      assert.ok(await until(2, () => rooms(a) === sent), `refused ${sent - 2} times: ${a.types().join(',')}`);
      assert.equal(a.last('room')!.close, true);
      a.send({ type: 'ack', req: a.last('room')!.req, ok: false, error: 'busy' });
    }
    const refused = rooms(a);
    assert.ok(await until(2, () => rooms(a) > refused));
    assert.equal(posted.length, 0);
    a.send({ type: 'ack', req: a.last('room')!.req, ok: true });
    assert.ok(await until(2, () => posted.length === 1));
    assert.deepEqual(posted[0], ['/play/blackjack/receipts', { request_id: RID2, seq: 5, ok: true }]);
  });
});

test('离场 takes the overlay down at once, and a game asked for while she still leaves opens once she has', async () => {
  await withTable(async ({ a, table, overlay, posted, notified }) => {
    table.feed(event(OPEN));
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => overlay.open));
    table.feed(LEFT);
    table.feed(event(CLOSE));
    assert.equal(overlay.open, false);
    assert.ok(await until(2, () => rooms(a) === 2));
    const leaving = a.last('room')!;
    table.feed(event({ ...OPEN, seq: 7 }));
    await sleep(50);
    assert.equal(rooms(a), 2, 'the renderer refuses an open while she leaves');
    a.send({ type: 'ack', req: leaving.req, ok: true });
    assert.equal((await ackRoom(a, 2, SEAT)).open, true);
    assert.ok(await until(2, () => posted.length === 3));
    assert.equal(overlay.open, true);
    assert.deepEqual(posted.map(([, b]) => (b as { ok: boolean }).ok), [true, true, true]);
    assert.deepEqual(notified, []);
  });
});

test('hidden or without a renderer while she still leaves the last game: the next table never shows, and agentd is told', async () => {
  for (const end of ['hidden', 'lost'] as const) {
    await withTable(async ({ a, table, overlay, posted }) => {
      table.feed(event(OPEN));
      await ackRoom(a, 0, SEAT);
      assert.ok(await until(2, () => overlay.open));
      table.feed(LEFT);
      table.feed(event(CLOSE));
      assert.ok(await until(2, () => rooms(a) === 2));
      const leaving = a.last('room')!;
      table.feed(event({ ...OPEN, seq: 7 }));
      if (end === 'hidden') {
        table.hidden();
        a.send({ type: 'ack', req: leaving.req, ok: true });
      } else a.close();
      const receipt = () => posted.map(([, b]) => b as { seq?: number; ok?: boolean }).find((b) => b.seq === 7);
      assert.ok(await until(2, () => receipt() !== undefined), end);
      assert.deepEqual([receipt()!.ok, overlay.open, rooms(a)], [false, false, 2], end);
    });
  }
});

test('a game that ended while the table was opening: the late answer does not bring the overlay up', async () => {
  await withTable(async ({ a, table, overlay, posted }) => {
    table.feed(event(OPEN));
    assert.ok(await until(2, () => rooms(a) === 1));
    table.feed(LEFT);
    await ackRoom(a, 0, SEAT);
    assert.ok(await until(2, () => posted.length === 1));
    assert.equal(overlay.open, false);
  });
});

test('left again before she stood up from the last game: agentd hears of the second close, and the next open goes, once she has', async () => {
  await withTable(async ({ a, table, posted }) => {
    table.feed(event(CLOSE));
    table.feed(event({ ...CLOSE, seq: 6 }));
    table.feed(event({ ...OPEN, seq: 7 }));
    assert.ok(await until(2, () => rooms(a) === 1));
    await sleep(50);
    assert.deepEqual([rooms(a), posted], [1, []], 'the renderer refuses all while she leaves');
    a.send({ type: 'ack', req: a.last('room')!.req, ok: true });
    await ackRoom(a, 1);
    assert.ok(await until(2, () => rooms(a) === 3), a.types().join(','));
    assert.equal(a.last('room')!.open, true);
  });
});
