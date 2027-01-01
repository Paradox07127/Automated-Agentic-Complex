// 一起看 in the shell (src/main/context/companion-watch.ts): which windows it offers, and what it tells agentd of the picked one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeImage } from 'electron';
import type { WatchState } from '../../../protocol/ui-bridge/desktop.mts';
import { HIDE_ALL, parseBlacklist } from '../src/common/attention.ts';
import type { C12Window } from '../src/common/ops.generated.ts';
import { CompanionWatch } from '../src/main/context/companion-watch.ts';
import { grayOf, together, wordsOf } from '../src/main/context/moments.ts';
import type { WindowReader } from '../src/main/context/window-read.ts';
import { attentionSample, err, ok } from './fake-helper.ts';
import { settle } from './wait.ts';

const win = (window_id: number, over: Partial<C12Window> = {}): C12Window => ({ window_id, pid: 700 + window_id, layer: 0, alpha: 1,
  bounds: { x: 0, y: 0, width: 800, height: 600 }, title: `title ${window_id}`, app_name: `App ${window_id}`, app_id: `app.${window_id}`, ...over });
const FILM = win(1, { app_name: 'IINA', app_id: 'com.colliderli.iina', title: 'film.mkv' });
const PICKED = { window_id: 1, pid: 701, app: 'IINA', bundle_id: 'com.colliderli.iina', title: 'film.mkv' };

/** A picture all of one gray level; `toJPEG` gives that level and the size. */
function plain(width: number, height: number, bitmap: Buffer = Buffer.alloc(width * height * 4, 255)): NativeImage {
  return { getSize: () => ({ width, height }), toBitmap: () => bitmap, toJPEG: () => Buffer.from(`${width}x${height}:${bitmap[0]}`),
    resize: (to: { width: number; height: number }) => plain(to.width, to.height, Buffer.alloc(to.width * to.height * 4, bitmap[0])),
    crop: (to: { width: number; height: number }) => plain(to.width, to.height, Buffer.alloc(to.width * to.height * 4, bitmap[0])) } as unknown as NativeImage;
}
const IMAGES = { createFromBuffer: (b: Buffer) => plain(1920, 1080, Buffer.alloc(1920 * 1080 * 4, b[0])),
  createFromBitmap: (b: Buffer<ArrayBufferLike>, size: { width?: number; height?: number }) => plain(size.width!, size.height!, b) };

function setup() {
  const s = { windows: [FILM] as C12Window[] | null, front: { pid: 701, windowId: 1 }, dead: false, now: 0, rules: parseBlacklist({ app_names: ['Secret'], titles: ['bank'] }),
    refusal: null as Awaited<ReturnType<WindowReader['refusal']>>, framed: () => {}, down: false, off: false, seen: Promise.resolve(), read: Promise.resolve(),
    timers: [] as (() => void)[], told: [] as string[], agentd: { watch: null, ended: null } as WatchState,
    shows: { why: 'paused' } as Awaited<ReturnType<WindowReader['picture']>>, next: { on: true, read: false, now: false, moments: [] as number[] }, indicatorRead: null as number | null, paused: false, listed: 0, ocr: Promise.resolve(), readFrom: [] as unknown[], sent: [] as [string, Record<string, unknown>][], pushed: [] as unknown[] };
  const c = new CompanionWatch({
    helper: { request: async (op, params) => {
      if (op !== 'ocr.recognize') return s.listed++, s.windows ? ok({ windows: s.windows }) : err('helper_exited');
      s.readFrom.push(params!.image);
      await s.ocr;
      return ok({ lines: [{ text: 'a line' }] });
    } },
    blacklist: () => s.rules, ownPids: () => [799], alive: () => !s.dead,
    front: () => ({ ...attentionSample().front!, ...s.front }),
    images: IMAGES,
    indicatorRead: () => s.indicatorRead,
    paused: () => s.paused,
    reader: { picture: async (_w, current) => current() ? s.shows : { why: 'paused' }, refusal: async (_w, current) => current() ? s.refusal : 'paused' },
    agentd: async (method, path, body) => {
      if (path === '/watch/frame' || path === '/watch/words' || path === '/watch/picture') {
        s.sent.push([path, body!]);
        if (path === '/watch/frame') s.framed();
        return { status: 200, body: path === '/watch/frame' ? { ...s.next } : {} };
      }
      if (method === 'POST') {
        const state = body!.state as string;
        s.told.push(state);
        s.agentd = state === 'gone' ? { watch: null, ended: 'window_gone' } : { watch: { ...s.agentd.watch!, paused: state === 'away' }, ended: null };
        const answer = { ...s.agentd };
        await s.seen;
        return { status: 200, body: answer };
      }
      if (s.down) return { status: 0, body: null };
      if (s.off) return { status: 409, body: { error: 'plugin_off', plugin: 'light_ai' } };
      await s.read;
      return { status: 200, body: { ...s.agentd } };
    },
    now: () => s.now,
    after: (_ms, fn) => { s.timers.push(fn); return () => { s.timers = s.timers.filter((f) => f !== fn); }; },
    changed: () => { s.pushed.push(c.shown().watch?.sees); },
  });
  const tell = async () => { c.receive({ event: 'watch_state', id: null, data: '{}' }); await settle(); };
  return { s, c, tell,
    start: async () => {
      c.agentd(true);
      await settle();
      s.agentd = { watch: { id: 'w1', window: PICKED, paused: false, sees: null }, ended: null };
      await tell();
    },
    second: async () => { s.now += 1000; for (const fn of s.timers.splice(0)) fn(); await settle(); } };
}

test('一起看 offers the windows of known programs: no excluded one, no browser, none of ours, none that cannot be told', async () => {
  const { s, c } = setup();
  s.windows = [FILM, win(2, { layer: 3 }), win(3, { app_name: 'Secret' }), win(4, { title: 'My Bank' }), win(5, { app_id: 'com.google.Chrome' }),
    win(6, { app_id: null, exe: 'msedge.exe' }), win(7, { app_id: 'Some.Package_x!App', exe: null }), win(8, { pid: 799 }), win(9, { app_id: null }), win(10, { app_name: null }),
    win(11, { layer: 25 }), win(12, { alpha: 0 }), win(13, { bounds: { x: 0, y: 0, width: 800, height: 30 } }), win(14, { app_id: 'local.agenticcomplex.companion' })];
  assert.deepEqual((await c.windows())!.map((w) => w.window_id), [1, 2]);
  assert.deepEqual((await c.windows())![0], PICKED);
  s.rules = HIDE_ALL;
  assert.deepEqual(await c.windows(), []);
  s.windows = null;
  assert.equal(await c.windows(), null);
});

test('一起看 pauses while the picked window does not show, and only its end or its program\'s ends it', async () => {
  const { s, start, second } = setup();
  await start();
  assert.deepEqual(s.told, ['front']);
  await second();
  assert.deepEqual(s.told, ['front'], 'no news, no word');
  // Another Space, or minimized: the whole program is behind.
  s.windows = [win(2)];
  s.front = { pid: 702, windowId: 2 };
  for (let i = 0; i < 20; i++) await second();
  assert.deepEqual(s.told, ['front', 'away']);
  s.windows = [win(2), FILM];
  await second();
  assert.deepEqual(s.told, ['front', 'away', 'shown']);
  s.rules = parseBlacklist({ app_names: ['IINA'] });
  await second();
  assert.equal(s.told.at(-1), 'away', 'excluded since');
  s.rules = parseBlacklist({});
  // Closed: its program shows another window, of the same name too.
  s.windows = [{ ...FILM, window_id: 20 }];
  s.front = { pid: 701, windowId: 20 };
  await second();
  assert.equal(s.told.at(-1), 'away');
  for (let i = 0; i < 5; i++) await second();
  assert.equal(s.told.at(-1), 'gone');
  assert.deepEqual(s.timers, []);
});

test('一起看 leaves no timer behind once its program quits, agentd ends it or the plug-in goes off', async () => {
  for (const [name, end] of Object.entries({
    quit: async (t) => { t.s.dead = true; await t.second(); assert.equal(t.s.told.at(-1), 'gone'); },
    ended: async (t) => { t.s.agentd = { watch: null, ended: 'quiet' }; await t.tell(); assert.equal(t.c.state.ended, 'quiet'); },
    off: async (t) => { t.c.agentd(false); },
  } satisfies Record<string, (t: ReturnType<typeof setup>) => Promise<void>>)) {
    const t = setup();
    await t.start();
    assert.equal(t.s.timers.length, 1, name);
    await end(t);
    assert.deepEqual([t.c.state.watch, t.s.timers], [null, []], name);
    const told = t.s.told.length;
    await t.second();
    assert.equal(t.s.told.length, told, name);
  }
});

test('一起看 gives agentd a small gray picture a second, and the words, read at full size, and the smaller pictures only when it asks', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  await second();
  assert.deepEqual(s.sent.map(([path, body]) => [path, body.seq]), [['/watch/frame', 0], ['/watch/frame', 1]]);
  assert.equal(Buffer.from(s.sent[0]![1].gray as string, 'base64').length, 128 * 72);
  s.next = { on: true, read: true, now: true, moments: [0, 999, 2] };
  await second();
  assert.deepEqual(s.sent.slice(3).map(([path, body]) => [path, body.lines ?? Buffer.from(body.jpeg as string, 'base64').toString()]),
    [['/watch/picture', '1280x720:10'], ['/watch/picture', '640x360:10'], ['/watch/words', ['a line']]]);
  assert.deepEqual(s.readFrom, [{ format: 'jpeg', width: 1920, height: 432, data: Buffer.from('1920x432:10').toString('base64') }]);
});

test('一起看 sends neither picture nor words of a window excluded since its picture was taken, nor later the moments from before', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  s.next = { on: true, read: true, now: true, moments: [0, 1] };
  s.framed = () => { s.refusal = 'blacklisted'; };
  await second();
  assert.deepEqual(s.sent.map(([path]) => path), ['/watch/frame', '/watch/frame']);
  s.framed = () => {};
  s.refusal = null;
  s.next = { on: true, read: true, now: false, moments: [] };
  let read = () => {};
  s.ocr = new Promise((resolve) => { read = resolve; });
  await second();
  s.refusal = 'secure_input';
  read();
  await settle();
  assert.deepEqual(s.sent.slice(2).map(([path]) => path), ['/watch/frame'], 'excluded while the words were read');
  s.refusal = null;
  s.next = { on: true, read: false, now: false, moments: [0, 1, 2] };
  await second();
  assert.deepEqual(s.sent.slice(3).map(([path]) => path), ['/watch/frame'], 'no moment from before is left');
});

test('一起看 reads no words off a picture that may not be sent any longer, and drops those whose reading a refusal fell into', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  for (const now of [true, false]) {
    s.next = { on: true, read: true, now, moments: [] };
    s.framed = () => { s.refusal = 'blacklisted'; };
    await second();
    assert.deepEqual(s.readFrom, [], `with a picture asked for: ${now}`);
    s.refusal = null;
  }
  s.framed = () => {};
  let read = () => {};
  s.ocr = new Promise((resolve) => { read = resolve; });
  await second();
  s.shows = { why: 'secure_input' };
  await second();
  s.shows = { image: Buffer.from([20]).toString('base64') };
  s.next = { on: true, read: false, now: false, moments: [] };
  await second();
  read();
  await settle();
  assert.deepEqual([s.readFrom.length, s.sent.filter(([path]) => path !== '/watch/frame')], [1, []]);
});

test('一起看 stops at once when she is hidden or the screen is not to be read, before agentd ends it', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  s.next = { on: true, read: true, now: true, moments: [0] };
  s.framed = () => { s.paused = true; };
  await second();
  const listed = s.listed;
  await second();
  assert.deepEqual([s.sent.map(([path]) => path), s.readFrom, s.listed], [['/watch/frame', '/watch/frame'], [], listed]);
  s.paused = false;
  s.framed = () => {};
  await second();
  assert.deepEqual(s.sent.slice(2).map(([path]) => path), ['/watch/frame', '/watch/picture', '/watch/words'], 'no moment from before is left');
});

test('一起看 takes the end of a watch also when an answer from before it comes late, and when agentd could not be asked at first', async () => {
  const { s, c, start, second, tell } = setup();
  await start();
  let answer = () => {};
  s.seen = new Promise((resolve) => { answer = resolve; });
  s.front = { pid: 702, windowId: 2 };
  await second();
  s.agentd = { watch: null, ended: 'quiet' };
  let read = () => {};
  s.read = new Promise((resolve) => { read = resolve; });
  await tell();
  answer();
  await settle();
  read();
  await settle();
  assert.deepEqual(c.state, { watch: null, ended: 'quiet' });
  s.seen = Promise.resolve();
  s.agentd = { watch: { id: 'w2', window: PICKED, paused: false, sees: null }, ended: null };
  s.down = true;
  await tell();
  assert.deepEqual(c.state, { watch: null, ended: 'quiet' });
  s.down = false;
  await second();
  assert.equal(c.shown().watch?.id, 'w2');
});

test('一起看 does not ask again while agentd says that it is off, and asks once its plug-ins change', async () => {
  const { s, c, start } = setup();
  await start();
  assert.equal(s.timers.length, 1);
  s.off = true;
  c.agentd(true);
  await settle();
  assert.deepEqual([c.state, s.timers.length], [{ watch: null, ended: null }, 0]);
  s.off = false;
  c.agentd(true);
  await settle();
  assert.equal(c.state.watch?.id, 'w1');
});

test('一起看 drops the moments of a window once it is excluded', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  s.windows = [{ ...FILM, title: 'my bank' }];
  await second();
  s.windows = [FILM];
  s.next = { on: true, read: false, now: false, moments: [0] };
  await second();
  assert.deepEqual(s.sent.map(([path]) => path), ['/watch/frame', '/watch/frame']);
});

test('一起看 drops the moments from before a password was typed, also when no send was waiting', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  s.shows = { why: 'secure_input' };
  await second();
  s.shows = { image: Buffer.from([20]).toString('base64') };
  s.next = { on: true, read: false, now: false, moments: [0] };
  await second();
  assert.deepEqual(s.sent.map(([path]) => path), ['/watch/frame', '/watch/frame']);
});

test('一起看 keeps the moments of a new watch when a reading left over from the last one ends', async () => {
  const { s, start, second, tell } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  s.next = { on: true, read: true, now: false, moments: [] };
  let read = () => {};
  s.ocr = new Promise((resolve) => { read = resolve; });
  await start();
  s.next = { on: true, read: false, now: false, moments: [] };
  s.agentd = { watch: { id: 'w2', window: PICKED, paused: false, sees: null }, ended: null };
  await tell();
  s.refusal = 'paused';
  read();
  await settle();
  s.refusal = null;
  s.next = { on: true, read: false, now: false, moments: [1] };
  await second();
  assert.deepEqual(s.sent.map(([path, body]) => [path, body.id]), [['/watch/frame', 'w1'], ['/watch/frame', 'w2'], ['/watch/frame', 'w2'], ['/watch/picture', 'w2']]);
});

test('一起看 goes on taking pictures while the words of one are still being read, and reads one at a time', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  s.next = { on: true, read: true, now: false, moments: [] };
  let read = () => {};
  s.ocr = new Promise((resolve) => { read = resolve; });
  await start();
  await second();
  await second();
  assert.deepEqual(s.sent.map(([path]) => path), ['/watch/frame', '/watch/frame', '/watch/frame']);
  read();
  await settle();
  assert.deepEqual(s.sent.slice(3).map(([path]) => path), ['/watch/words']);
});

test('一起看 leaves the capture indicator to the others for a moment each minute, and never where there is none', async () => {
  const { s, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  const pictures = async (seconds: number) => {
    const before = s.sent.length;
    for (let i = 0; i < seconds; i++) await second();
    return s.sent.length - before;
  };
  await start();
  assert.equal(await pictures(200), 200);
  s.indicatorRead = s.now;
  assert.equal(await pictures(60), 60);
  assert.equal(await pictures(4), 0);
  s.indicatorRead = s.now;
  assert.equal(await pictures(60), 60);
  // Nobody reads it: she goes on after a while.
  assert.ok(await pictures(60) >= 45);
});

test('一起看 takes no more pictures once agentd knows of no such watch, though the word of its end was lost', async () => {
  const { s, c, start, second } = setup();
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await start();
  s.agentd = { watch: null, ended: 'user' };
  s.next = { ...s.next, on: false };
  await second();
  await settle();
  assert.deepEqual([c.state, s.timers], [{ watch: null, ended: 'user' }, []]);
});

test('一起看 sends nothing of a window that may not be read, and says when the system denies it', async () => {
  const { s, c, start, second } = setup();
  s.shows = { why: 'secure_input' as never };
  await start();
  assert.deepEqual([s.sent, c.shown().watch!.sees], [[], null]);
  s.shows = { why: 'permission_denied' };
  await second();
  assert.deepEqual([s.sent, c.shown().watch!.sees], [[], 'no_permission']);
  s.shows = { why: 'secure_input' };
  await second();
  assert.equal(c.shown().watch!.sees, 'no_permission', 'a password typed meanwhile gives no permission');
  s.shows = { image: Buffer.from([10]).toString('base64') };
  await second();
  assert.equal(c.shown().watch!.sees, null);
});

test('一起看 says that she sees no picture once several in a row failed, until one comes, and begins anew after a pause', async () => {
  const { s, c, start, second } = setup();
  const image = { image: Buffer.from([10]).toString('base64') };
  s.shows = image;
  await start();
  s.pushed = [];
  for (const why of ['secure_input', 'capture_failed', 'unidentified', 'blacklisted'] as const) {
    s.shows = { why };
    await second();
    await second();
    assert.deepEqual([c.shown().watch!.sees, s.pushed], [null, []], `${why}: may pass in a moment`);
    await second();
    await second();
    assert.deepEqual([c.shown().watch!.sees, s.pushed], ['no_picture', ['no_picture']], why);
    s.shows = image;
    await second();
    assert.deepEqual([c.shown().watch!.sees, s.pushed], [null, ['no_picture', null]], why);
    s.pushed = [];
  }
  s.shows = { why: 'secure_input' };
  for (let i = 0; i < 3; i++) await second();
  s.windows = [];
  await second();
  s.windows = [FILM];
  await second();
  assert.equal(c.shown().watch!.sees, null, 'one failure after the window came back');
  s.shows = { why: 'paused' };
  for (let i = 0; i < 5; i++) await second();
  assert.equal(c.shown().watch!.sees, null, 'the screen is off');
});

test('一起看 says no picture, not that the window went, while the windows cannot be read or the window is excluded', async () => {
  const { s, c, start, second } = setup();
  const row = () => { const w = c.shown().watch!; return w.paused ? 'paused' : w.sees; };
  const image = { image: Buffer.from([10]).toString('base64') };
  s.shows = image;
  await start();
  for (const [name, fails] of Object.entries({
    unread: () => { s.windows = null; },
    excluded: () => { s.windows = [{ ...FILM, title: 'My Bank' }]; },
  })) {
    const rows: unknown[] = [];
    fails();
    for (let i = 0; i < 4; i++) { await second(); rows.push(row()); }
    assert.deepEqual([rows, s.told.at(-1)], [[null, null, 'no_picture', 'no_picture'], 'away'], name);
    s.windows = [FILM];
    await second();
    assert.equal(row(), null, name);
  }
  // It really went while the sentence stood: agentd is told nothing new, the page is.
  s.windows = null;
  for (let i = 0; i < 3; i++) await second();
  s.pushed = [];
  s.windows = [];
  await second();
  assert.deepEqual([row(), s.pushed.length], ['paused', 1]);
  s.windows = null;
  for (let i = 0; i < 5; i++) await second();
  assert.equal(row(), 'paused', 'nobody knows that it came back');
});

test('the moments stand in the order of time, two in a row, and the words come from the lower part', () => {
  let made: Buffer = Buffer.alloc(0);
  const level = (n: number) => plain(40, 60, Buffer.alloc(40 * 60 * 4, n));
  together({ ...IMAGES, createFromBitmap: (b, size) => { made = Buffer.from(b); return IMAGES.createFromBitmap(b, size); } }, [level(1), level(2), level(3)]);
  const at = (x: number, y: number) => made[(y * 80 + x) * 4];
  assert.deepEqual([at(0, 0), at(40, 1), at(3, 60), at(79, 119)], [1, 2, 3, 0]);
  // The 1 of the first and the foot of the 2 of the second: white dots in a black box.
  assert.deepEqual([at(30, 40), at(28, 36), at(40 + 26, 50), at(40 + 21, 33)], [255, 255, 255, 0]);
  together({ ...IMAGES, createFromBitmap: (b, size) => { made = Buffer.from(b); return IMAGES.createFromBitmap(b, size); } }, [level(1), undefined, level(3)]);
  assert.deepEqual([at(0, 0), at(40, 1), at(68, 36), at(3, 60)], [1, 0, 0, 3], 'one that is gone leaves its place empty');
  assert.doesNotThrow(() => together(IMAGES, [plain(1280, 20)]), 'a window lower than the number');
  assert.equal(Buffer.from(grayOf(plain(1280, 720)), 'base64')[0], 255);
  assert.deepEqual([wordsOf(plain(1280, 720)).width, wordsOf(plain(1280, 720)).height], [1280, 288]);
});
