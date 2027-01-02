import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parseBlacklist, parseUserEntries, type AttentionSample } from '../src/common/attention.ts';
import { PUSHED_FEED, type MotionRequest, type Part, type RenderRequest, type Mask } from '../src/common/capture.ts';
import { focusClear, FrameHub, type DesktopFrame, type ShareOptions } from '../src/main/stream/frames.ts';
import { settle } from './wait.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';

const left = { x: -1280, y: 100, width: 1280, height: 800 };
const right = { x: 0, y: 0, width: 1920, height: 1080 };
const target = { x: 10, y: 20, width: 960, height: 540 };
const foreground = { pid: 10, window_id: 42, app_id: 'editor', app_name: 'Editor', bounds: target, layer: 0 as number | undefined, alpha: 1 as number | undefined,
  belongs_to: undefined as number | null | undefined };
/** The menu bar's strip: listed before every app's windows. */
const menuBar = { ...foreground, pid: 5, window_id: 2, app_id: 'menus', app_name: 'Menus', layer: 24 };
const WHOLE: Part = [0, 0, 1, 1];
const MOTION = new Uint8Array([1]);
const privateWindow = { pid: 11, window_id: 43, app_id: 'secret', app_name: 'Secret', bounds: left };

type Tab = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

/** Where the masks are, whichever window each is for. */
const places = (masks: Mask[]) => masks.map(({ windowId: _, ...place }) => place);

function fixture(panelBounds: () => typeof target | null = () => null) {
  const requests: RenderRequest[] = [], motions: MotionRequest[] = [], tracks: string[][] = [];
  const h = { cursor: right, panel: false, locked: false, paused: false, hidden: false, probe: true, stopped: 0, windows: [foreground, privateWindow], drawing: 0,
    avatar: null as DesktopFrame['target'], leftOut: [] as number[], maskedWindows: [] as (number | undefined)[][], asked: [] as number[][], onDraw: () => {}, captured: () => Date.now(), steady: 0, still: false, stale: false, refreshes: 0, data: '', onList: () => {}, onMotion: () => {}, time: 1,
    rules: parseBlacklist({ bundle_ids: ['secret'] }),
    displays: [{ id: 'one', bounds: left, points: 1280 }, { id: 'two', bounds: right, points: 1920 }], ops: [] as string[], avatarExcluded: false, shares: [] as boolean[],
    screens: [{ id: 'one', bounds: left, points: 1280 }, { id: 'two', bounds: right, points: 1920 }],
    /** `sampled`: the last sample of the attention beat, where it is older than `front`. */
    front: { front: { windowId: 42, pid: 10, bundleId: 'editor' } } as AttentionSample, sampled: null as AttentionSample | null, bar: null as number | null,
    browserTab: { ok: true, result: { url_host: 'example.com', incognito: false } } as Tab | ((windowId: unknown) => Tab | Promise<Tab>) };
  const reader: ConstructorParameters<typeof FrameHub>[0]['reader'] = {
    async sources(ids) { tracks.push(ids); },
    stopDesktop() {},
    refresh() { h.refreshes++; },
    steady: () => h.steady,
    drawn: null,
    changed: null,
    async read(req) {
      h.maskedWindows.push(req.masks.map(m => m.windowId));
      requests.push({ ...req, masks: places(req.masks) });
      h.onDraw();
      if (h.still && !req.force) return null;
      return { data: h.data || req.purpose, width: 2560, height: 864, at: h.captured(), ...(h.stale && { stale: true }) };
    },
    async motion(req) { motions.push({ ...req, masks: places(req.masks) }); h.onMotion(); return { jpeg: MOTION, at: Date.now(), time: h.time }; },
    dispose: () => h.stopped++,
  };
  const hub = new FrameHub({
    reader,
    cursorScreen: () => h.cursor,
    displays: async () => h.displays,
    screens: async () => h.screens,
    helper: { request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
      h.ops.push(op);
      if (op === 'windows.list') {
        const windows = [...h.windows];
        h.onList();
        return { ok: true, result: { windows } };
      }
      if (op === 'browser.front_tab') return typeof h.browserTab === 'function' ? h.browserTab(params.window_id) : h.browserTab;
      const { front } = h.front;
      return h.probe ? { ok: true, result: { focus_clear: false, secure_input: true, locked: h.locked, front: params.signals_only || !front ? null
        : { pid: front.pid, app_id: front.bundleId, window: { window_id: front.windowId } } } } : { ok: false, error: { code: 'timeout', message: '' } };
    } },
    ownPids: () => [process.pid, 271], drawing: () => h.drawing, avatar: () => h.avatar, uncaptured: ids => { h.asked.push(ids); return ids.filter(id => h.leftOut.includes(id)); }, avatarExcluded: () => h.avatarExcluded, sharing: on => { h.shares.push(on); }, panelBounds, panelWindow: () => h.bar,
    panelFocused: () => h.panel, paused: () => h.paused, hidden: () => h.hidden,
    blacklist: () => h.rules,
    front: () => h.sampled ?? h.front,
  });
  /** Shares until its `stop`; pictures come at a request's pace. */
  const share = (send: (frame: DesktopFrame) => Promise<void>, failed: (reason: string) => void, over: Partial<ShareOptions> = {}) =>
    hub.share({ side: 2576, patches: 4784, only: false, chosen: () => null, busy: () => true, ...over },
      async frame => { await send(frame); return true; }, failed).stop;
  return { hub, reader, h, share, tracks, requests, motions };
}

test('while her input is on its way no picture leaves, then one that shows it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub } = fixture(), sent: number[] = [];
  h.displays = h.displays.map(d => ({ ...d, id: PUSHED_FEED + d.id }));
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.at); return true; }, () => {});
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  try {
    await settle();
    share.beforeInput();
    for (let i = 0; i < 5; i++) await tick(100);
    assert.deepEqual(sent, [1000]);
    share.afterInput();
    h.data = 'changed';
    await tick(100);
    await tick(100);
    assert.equal(sent.length > 1 && sent[1] >= 1500, true, String(sent));
  } finally { share.stop(); }
});

for (const pushed of [true, false]) test(`a still desktop gives one fresh full picture after input, even when an older upload finishes later (${pushed ? 'pushed' : 'track'})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub, requests } = fixture();
  h.still = true;
  if (pushed) h.displays = h.displays.map(d => ({ ...d, id: PUSHED_FEED + d.id }));
  const upload = Promise.withResolvers<void>(), sent: number[] = [], failures: string[] = [];
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true }, async f => {
    sent.push(f.picture.at);
    await upload.promise;
    return true;
  }, reason => failures.push(reason));
  const tick = async (ms = 100) => { t.mock.timers.tick(ms); await settle(); };
  try {
    await settle();
    t.mock.timers.tick(10);
    share.afterInput();
    share.afterInput();
    upload.resolve();
    await settle();
    // A track does not say when its picture was taken: it gives the time it is read.
    if (pushed) h.captured = () => 1000;
    await tick();
    assert.deepEqual(sent, [1000], 'an older source picture may not show the input yet');
    if (pushed) {
      h.steady = Infinity;
      for (let i = 0; i < 4; i++) await tick();
      assert.deepEqual(sent, [1000], 'nor one from before a change of the capture');
      h.steady = 1010;
    }
    for (let i = 0; i < 8; i++) await tick();
    assert.equal(sent.length, 2);
    assert.ok(sent[1] >= 1310, `with no newer one since, it is the screen as it is now: ${sent}`);
    assert.equal(requests.at(-1)?.force, false);
    share.afterInput();
    h.onDraw = () => { h.locked = true; };
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(sent.length, 2);
    assert.ok(failures.length && failures.every(f => f === 'paused'));
  } finally { share.stop(); }
});

test('the picture that shows an input goes out as soon as it is drawn, and no other one early', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub, reader } = fixture(), sent: number[] = [];
  h.displays = h.displays.map(d => ({ ...d, id: PUSHED_FEED + d.id }));
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.at); return true; }, () => {});
  const drawn = async () => { reader.drawn?.(PUSHED_FEED + 'two', h.captured()); await settle(); };
  try {
    await settle();
    await drawn();
    share.beforeInput();
    await drawn();
    assert.deepEqual(sent, [1000]);
    t.mock.timers.tick(10);
    share.afterInput();
    h.captured = () => 1000;
    await drawn();
    assert.deepEqual(sent, [1000], 'a picture from before the input');
    h.captured = () => 1010;
    await drawn();
    assert.deepEqual(sent, [1000], 'one from before the app drew what the input did');
    h.data = 'changed';
    await drawn();
    assert.deepEqual(sent, [1000, 1010]);
    await drawn();
    assert.equal(sent.length, 2);
  } finally { share.stop(); }
  assert.equal(reader.drawn, null);
});

test('a change of the screen is looked at as it comes, and one that never ends no more often than a still screen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const { h, hub, reader, requests } = fixture();
  let busy = false;
  h.still = true;
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => busy }, async () => true, () => {});
  /** The looks in each of `seconds`, while the screen changes every 100 ms, which only a watched one tells, or never. */
  const looks = async (seconds: number, changing: boolean) => {
    const counts: number[] = [];
    h.still = !changing;
    for (let s = 0; s < seconds; s++) {
      const before = requests.length;
      for (let i = 0; i < 10; i++) {
        t.mock.timers.tick(100);
        if (changing && requests.at(-1)?.watch) reader.changed?.();
        await settle();
      }
      counts.push(requests.length - before);
    }
    return counts;
  };
  try {
    await settle();
    assert.equal(requests.at(-1)?.watch, true);
    assert.deepEqual(await looks(3, false), [2, 2, 2]);
    t.mock.timers.tick(20);
    const before = requests.length;
    reader.changed?.();
    await settle();
    assert.equal(requests.length, before + 1, 'at once');
    const [first, ...rest] = await looks(8, true);
    assert.ok(first <= 6 && rest.slice(1).every(n => n === 2), String([first, ...rest]));
    assert.ok(requests.slice(-8).every(r => !r.watch), 'nobody compares for looks that would come no sooner');
    await looks(3, false);
    assert.equal(requests.at(-1)?.watch, true, 'watched again once it rests');
    h.onDraw = () => { reader.changed?.(); };
    assert.deepEqual(await looks(2, false), [2, 2], 'a change told before the picture is drawn is on it');
    h.onDraw = () => {};
    h.hidden = true;
    reader.changed?.();
    const seen = requests.length;
    await looks(2, true);
    assert.equal(requests.length, seen, 'none while she is hidden');
    h.hidden = false;
    busy = true;
    assert.deepEqual((await looks(3, false)).slice(1), [10, 10]);
    t.mock.timers.tick(20);
    const working = requests.length;
    reader.changed?.();
    await settle();
    assert.equal(requests.length, working + 1, 'at once while she works too');
    assert.deepEqual((await looks(4, true)).slice(1), [10, 10, 10]);
    share.beforeInput();
    await looks(1, false);
    assert.equal(requests.at(-1)?.watch, false, 'what her input changes is told by the picture that shows it');
  } finally { share.stop(); }
  assert.equal(reader.changed, null);
});

for (const held of ['', 'the step before']) test(`a picture that comes late on a busy computer is waited for, not the ${held ? 'unsent' : 'sent'} one from before the input`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub, reader } = fixture(), sent: [string, number][] = [];
  h.still = true;
  h.displays = h.displays.map(d => ({ ...d, id: PUSHED_FEED + d.id }));
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true }, async f => { sent.push([f.picture.data, Date.now()]); return true; }, () => {});
  const tick = async (times: number) => { for (let i = 0; i < times; i++) { t.mock.timers.tick(100); await settle(); } };
  /** `at`: of the display without a change, which a picture of both goes by. */
  const push = async (data: string, at = Date.now()) => { h.data = data; h.captured = () => at; reader.drawn?.(PUSHED_FEED + 'two', Date.now()); await settle(); };
  try {
    await settle();
    share.beforeInput();
    if (held) await push(held);
    t.mock.timers.tick(10);
    h.captured = () => 1000;
    share.afterInput();
    await tick(7);
    await push('late');
    assert.deepEqual(sent, [['desktop', 1000], ['late', 1710]]);
    h.captured = () => 1710;
    t.mock.timers.tick(10);
    share.afterInput();
    await tick(9);
    assert.equal(sent.length, 3, 'a screen the input did not change goes out too');
    assert.ok(sent[2][1] - 1720 <= 900, String(sent[2]));
    const input = Date.now();
    share.afterInput();
    await push('one of two displays', 1710);
    await tick(4);
    assert.equal(sent[3][0], 'one of two displays');
    assert.ok(sent[3][1] - input <= 400, 'one that came in time is held no longer than before');
  } finally { share.stop(); }
});

test('a display picture that comes while the one from before an input is read goes out in its place', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub, reader } = fixture(), sent: string[] = [];
  h.displays = h.displays.map(d => ({ ...d, id: PUSHED_FEED + d.id }));
  h.data = 'before';
  h.captured = () => 1000;
  const share = hub.share({ side: 2560, patches: 4784, only: false, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.data); return true; }, () => {});
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  try {
    await settle();
    await tick(10);
    share.afterInput();
    h.onDraw = () => {
      if (Date.now() < 1810) return;
      h.onDraw = () => { h.data = 'after'; h.captured = () => 1805; };
      reader.drawn!(PUSHED_FEED + 'two', 1805);
    };
    for (let i = 0; i < 12; i++) await tick(100);
    assert.deepEqual(sent.slice(0, 2), ['before', 'after']);
  } finally { share.stop(); }
});

test('sharing reads no picture before its displays are open, also when a follow that cannot start asks for its own meanwhile', async () => {
  const { hub, reader, requests, share } = fixture();
  const opens = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let asked = 0;
  reader.sources = () => opens[asked++]?.promise ?? Promise.resolve();
  void hub.startMotion('follow', 'two').catch(() => {});
  await settle();
  const stop = share(async () => {}, () => {});
  await settle();
  void hub.startMotion('follow', 'one').catch(() => {});
  await settle();
  opens[0].resolve();
  await settle(5);
  try {
    assert.deepEqual([asked, requests.length], [2, 0]);
    opens[1].reject(new Error('no_frames'));
    await settle(5);
    assert.equal(requests.length, 1);
  } finally { stop(); }
});

test('a track that still gives the picture from before an input is read again until it shows the input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub } = fixture(), sent: [string, number][] = [];
  const share = hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true }, async f => { sent.push([f.picture.data, Date.now()]); return true; }, () => {});
  const tick = async (times: number) => { for (let i = 0; i < times; i++) { t.mock.timers.tick(100); await settle(); } };
  try {
    await settle();
    t.mock.timers.tick(10);
    share.afterInput();
    await tick(6);
    h.data = 'late';
    await tick(1);
    assert.deepEqual(sent, [['desktop', 1000], ['late', 1710]]);
  } finally { share.stop(); }
});

test('two displays, a track of its own for pose and a native-scale window crop for control', async () => {
  const { hub, h, share, requests, motions } = fixture();
  const first = Promise.withResolvers<DesktopFrame>();
  const stop = share(async f => first.resolve(f), first.reject);
  try {
    const d = await first.promise;
    assert.deepEqual(d.screens, [right, left], 'the display under the pointer first');
    assert.deepEqual(requests[0].masks, [left]);
    assert.deepEqual([requests[0].side, requests[0].patches], [2576, 4784]);
    await hub.startMotion('follow', 'two');
    await hub.motionFrame('follow', [.25, 0, .5, 1]);
    assert.deepEqual(motions, [{ motion: [.25, 0, .5, 1], side: 640, whole: false, masks: [], bounds: right }]);
    const active = { frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 };
    assert.equal(await hub.control(active), 'control');
    assert.deepEqual(requests.at(-1)?.crop, target);
    h.windows.unshift({ ...privateWindow, bounds: target });
    assert.equal(await hub.control(active), null, 'a covered window cannot reuse the desktop');
    stop();
    assert.deepEqual(h.shares, [true, false]);
    assert.equal(h.stopped, 0, 'stopping collaboration leaves the selected motion source');
    assert.equal((await hub.motionFrame('follow', WHOLE)).jpeg, MOTION);
    hub.stopMotion('follow');
    assert.equal(h.stopped, 1);
    await assert.rejects(hub.motionFrame('follow', WHOLE));
  } finally { stop(); hub.stopMotion(); }
});

test('secure input the helper does not know is asked once more; only a known false makes the focus clear', async () => {
  for (const { answers, known } of SECURE_READINGS) {
    const secure = secureAnswers(answers);
    assert.equal(await focusClear({ request: async (): Promise<FakeAnswer> => ({ ok: true, result: { focus_clear: true, locked: false, secure_input: secure() } }) }),
      known, JSON.stringify(answers));
  }
});

test('focus returning from the collaboration panel discards the interrupted frame and checks again', async () => {
  const { h, share, requests } = fixture();
  const ready = Promise.withResolvers<void>(), events: string[] = [];
  h.onDraw = () => {
    if (requests.length === 1) {
      h.panel = true;
      setTimeout(() => { h.panel = false; }, 24);
    } else if (requests.length === 3) h.locked = true;
  };
  const stop = share(async () => { events.push('received-' + requests.length); },
    reason => { events.push(reason); ready.resolve(); });
  try {
    await ready.promise;
    assert.deepEqual(events, ['received-2', 'paused']);
    assert.equal(requests[1].force, true);
  } finally { stop(); }
});

test('a brush does not obscure the entire desktop, a moving bubble drops its frame and a private window interrupts', async () => {
  const panel = { x: 110, y: 815, width: 610, height: 98 };
  const { h, share, requests } = fixture(() => panel);
  const paper = { ...foreground, pid: process.pid, window_id: 100, bounds: right };
  const bubble = { ...paper, window_id: 101, bounds: { x: 75, y: 90, width: 120, height: 38 } };
  const events: string[] = [];
  const done = Promise.withResolvers<void>();
  h.drawing = paper.window_id;
  h.windows.unshift(paper, bubble);
  h.onDraw = () => {
    if (requests.length === 1) bubble.bounds = { ...bubble.bounds, x: 127 };
    if (requests.length === 3) h.windows.unshift({ ...privateWindow, window_id: 80, bounds: right });
  };
  const stop = share(async () => {
    events.push('published-' + requests.length);
    if (requests.length >= 3) done.reject(new Error('private frame escaped'));
  }, reason => { events.push(reason); done.resolve(); });
  try {
    await done.promise;
    assert.deepEqual(events, ['published-2', 'view_changed']);
    assert.deepEqual(requests[1].masks, [panel, bubble.bounds, left], 'the system list omitted the protected panel');
    assert.equal(requests[1].force, true);
  } finally { stop(); }
});

test('what is under the collaboration bar shows once the capture leaves the bar out, and is masked until then', async () => {
  const panel = { x: 110, y: 815, width: 610, height: 98 };
  const { h, share, requests } = fixture(() => panel);
  h.bar = 900;
  const done = Promise.withResolvers<void>();
  const stop = share(async () => {
    if (requests.length >= 2) done.resolve();
    h.leftOut = [900];
  }, reason => done.reject(new Error(reason)));
  try {
    await done.promise;
    assert.ok(h.asked.every(ids => ids.includes(900)));
    assert.deepEqual([requests[0].masks, requests.at(-1)!.masks], [[panel, left], [left]]);
    assert.deepEqual(h.maskedWindows[0], [900, 43], 'each mask names its window');
  } finally { stop(); }
});

test('a window of hers that has just opened over everything holds the pictures until the capture leaves it out', async () => {
  const { h, share, requests } = fixture();
  h.windows.unshift({ pid: 271, window_id: 901, app_id: 'hers', app_name: 'Hers', bounds: right });
  const first = Promise.withResolvers<void>(), stop = share(async () => first.resolve(), first.reject);
  try {
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(requests.length, 0, 'a picture with the window she works on painted over tells the model nothing');
    h.leftOut = [901];
    await first.promise;
    assert.deepEqual([requests[0].masks, requests[0].shown], [[left], [42]]);
  } finally { stop(); }
});

test('only the linked player surface uses the figure mask, a different host window stays fully hidden', async () => {
  const { h, share, requests } = fixture();
  const figure = { x: 1347, y: 544, width: 231, height: 355 };
  h.windows.unshift({ ...foreground, pid: 271, window_id: 120, bounds: right },
    { ...foreground, pid: 271, window_id: 121, bounds: target });
  h.avatar = { pid: 271, windowId: 120, bounds: figure };
  const next = Promise.withResolvers<void>();
  const stop = share(async () => {
    if (requests.length > 1) next.resolve();
    h.avatar = null;
  }, next.reject);
  try {
    await next.promise;
    const [mask, other, privateMask] = requests[0].masks;
    assert.ok(mask.x <= figure.x && mask.y <= figure.y && mask.x + mask.width >= figure.x + figure.width
      && mask.y + mask.height >= figure.y + figure.height && mask.x > target.x + target.width);
    assert.deepEqual([other, privateMask], [target, left]);
    assert.deepEqual(requests[1].masks, [right, target, left]);
  } finally { stop(); }
});

test('the large view follows the pointer while no request runs, and stays with the request that began on it', async () => {
  for (const busy of [false, true]) {
    const { h, share, requests, tracks } = fixture();
    const done = Promise.withResolvers<void>();
    const events: unknown[] = [];
    const stop = share(async frame => {
      events.push(frame.screens);
      if (events.length > 1) done.resolve();
      h.cursor = left;
    }, reason => events.push(reason), { busy: () => busy });
    try {
      await done.promise;
      assert.deepEqual(events, busy ? [[right, left], [right, left]] : [[right, left], 'view_changed', [left, right]]);
      assert.deepEqual([...new Set(requests.map(r => r.tiles.map(t => t.id).join()))], busy ? ['two,one'] : ['two,one', 'one,two']);
      assert.deepEqual(tracks, [['one', 'two']]);
    } finally { stop(); }
  }
});

test('the window in front alone shows, on its own display: what is over it is masked and a menu of its app opens no other view', async () => {
  const { h, share, requests, tracks } = fixture();
  const over = { ...foreground, pid: 12, window_id: 50, app_id: 'chat', app_name: 'Chat', bounds: { x: 900, y: 500, width: 300, height: 200 } };
  const menu = { ...foreground, window_id: 51, bounds: { x: 20, y: 40, width: 80, height: 200 } };
  const elsewhere = { ...foreground, pid: 13, window_id: 52, app_id: 'mail', app_name: 'Mail', bounds: { x: 1200, y: 800, width: 300, height: 200 } };
  h.cursor = left;
  h.windows = [over, foreground, elsewhere, privateWindow];
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => {
    events.push([frame.screens, frame.target?.windowId]);
    if (events.length === 1) h.windows = [over, menu, foreground, elsewhere, privateWindow];
    else done.resolve();
  }, reason => events.push(reason), { only: true });
  try {
    await done.promise;
    assert.deepEqual(events, [[[right], 42], [[right], 42]]);
    assert.deepEqual(tracks, [['one'], ['two']]);
    const asked = new Set(requests.map(r => JSON.stringify([r.allowed, r.masks])));
    assert.deepEqual([...asked].map(r => JSON.parse(r)), [[[target], [over.bounds]], [[menu.bounds, target], [over.bounds]]]);
  } finally { stop(); }
});

test('sharing one window, a look goes by the window in front now and never shows another document of the app over it', async () => {
  const { h, hub, reader, requests } = fixture(), frames: DesktopFrame[] = [], step = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const note = { ...foreground, title: 'Note' }, letter = { ...foreground, window_id: 44, title: 'Private letter', bounds: { x: 200, y: 100, width: 900, height: 400 } };
  const sheet = { ...letter, window_id: 45, belongs_to: 44, title: 'Save', bounds: { x: 350, y: 110, width: 600, height: 300 } };
  h.windows = [note];
  h.sampled = h.front;
  const share = hub.share({ side: 2576, only: true, chosen: () => null, busy: () => false }, async frame => {
    frames.push(frame);
    if (frames.length === 1) step.resolve();
    else done.resolve();
    return true;
  }, () => {});
  try {
    await step.promise;
    await settle();
    // The user goes to the other document: the screen tells of it before the next beat does.
    h.windows = [sheet, letter, note];
    h.front = { front: { windowId: 44, pid: 10, bundleId: 'editor' } } as AttentionSample;
    reader.changed!();
    await done.promise;
    assert.deepEqual(frames.map(f => f.target?.windowId), [42, 44]);
    assert.deepEqual(requests.at(-1)!.allowed, [sheet.bounds, letter.bounds], 'its sheet shows with it');
  } finally { share.stop(); }

  // The list already has the other document on top while the first is still said to be in front.
  const between = fixture(), sent = Promise.withResolvers<void>();
  between.h.windows = [letter, note];
  const stop = between.share(async () => sent.resolve(), () => {}, { only: true });
  try {
    await sent.promise;
    assert.deepEqual([between.requests[0].allowed, between.requests[0].masks], [[target], [letter.bounds]]);
  } finally { stop(); }
});

test('a picture taken before the window or page in front changed never leaves', async () => {
  const secret = { ...privateWindow, bounds: target }, display = { id: PUSHED_FEED + '2', bounds: right, points: 1920 };
  const page = (title: string) => ({ ...foreground, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title });
  type Fixture = ReturnType<typeof fixture>['h'];
  const away = { front: { windowId: 43, pid: 11, bundleId: 'secret' } } as AttentionSample;
  const hide = (h: Fixture) => { h.windows = [secret, foreground]; h.front = away; };
  // Each: from the view sent first to the one in front again, with the excluded one on the screen between them.
  const cases: [string, boolean, (h: Fixture, back: () => void) => void][] = [
    ['a look sees the excluded window', true, (h, back) => { hide(h); setTimeout(back, 150); }],
    ['it is there only once the picture is taken', true, (h, back) => { h.onDraw = () => { h.onDraw = () => {}; hide(h); setTimeout(back, 50); }; setTimeout(back, 150); }],
    ...[true, false].map(only => ['a page passed by between two looks', only, (h, back) => { h.windows = [page('Three')]; back(); }] as typeof cases[number]),
  ];
  for (const [name, only, change] of cases) {
    const { h, hub, reader } = fixture(), sent: string[] = [], editor = h.front, first = Promise.withResolvers<void>();
    let done = first;
    h.displays = [display];
    h.windows = [foreground, secret];
    if (name.includes('page')) {
      h.rules = parseBlacklist({ domains: ['bank.example'] });
      h.windows = [page('One')];
    }
    const share = hub.share({ side: 2576, only, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.data); done.resolve(); return true; }, () => {});
    try {
      await first.promise;
      sent.length = 0;
      done = Promise.withResolvers();
      const returned = Promise.withResolvers<void>();
      change(h, () => {
        if (!name.includes('page')) [h.windows, h.front] = [[foreground, secret], editor];
        returned.resolve();
      });
      const taken = Date.now();
      h.captured = () => taken;
      h.data = 'of the excluded one';
      await returned.promise;
      await new Promise(resolve => setTimeout(resolve, 220));
      assert.deepEqual(sent, [], name);
      h.captured = () => Date.now();
      h.data = 'of now';
      reader.drawn!(display.id, Date.now());
      await done.promise;
      assert.equal(sent[0], 'of now', name);
    } finally { share.stop(); }
  }
});

test('a picture taken while another app was in front between two looks never leaves, and one of an app that may show waits for nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const secret = { ...privateWindow, bounds: { x: 600, y: 300, width: 900, height: 500 } };
  const other = { ...foreground, window_id: 44, pid: 12, app_id: 'notes', app_name: 'Notes', bounds: secret.bounds };
  const cases: [string, boolean, typeof secret | typeof other | null, number, boolean, { leftOut?: number[]; rules?: ReturnType<typeof parseBlacklist>; stays?: boolean; typed?: boolean }?][] = [
    ['an excluded app over whole displays', false, secret, 11, true],
    ['an excluded app just after an input of hers, and the next picture comes late', false, secret, 11, true, { typed: true }],
    ['an excluded app that has no window before and after', false, null, 11, true],
    ['a new window of an excluded app whose other one the capture leaves out', false, secret, 11, true, { leftOut: [43] }],
    ['an excluded app over the one window', true, secret, 11, true],
    ['an app that is not to be shown with the one window', true, other, 12, true],
    ['an app that may show', false, other, 12, false],
    ['an app that may show, and the user stays there', false, other, 12, false, { stays: true }],
    ['an app that may show but for some titles', false, other, 12, true, { rules: parseBlacklist({ titles: ['salary'] }) }],
    ['such an app, and the user stays there', false, other, 12, true, { rules: parseBlacklist({ titles: ['salary'] }), stays: true }],
    ['an app without a window while nothing is excluded', false, null, 12, false, { rules: parseBlacklist({}) }],
    ['a window of ours', true, secret, 271, false],
    ['the app whose window shows', true, secret, 10, false],
  ];
  for (const reading of [false, true]) for (const [app, only, behind, pid, waits, { leftOut = [], rules, stays, typed } = {}] of cases) {
    if (stays && reading) continue; // the view changed under that picture
    const name = `${app}, ${reading ? 'while a picture is read' : 'during an upload'}`;
    const { h, hub } = fixture(), sent: string[] = [], id = PUSHED_FEED + '2', uploads: PromiseWithResolvers<void>[] = [];
    h.displays = [{ id, bounds: right, points: 1920 }];
    h.windows = behind ? [foreground, behind] : [foreground];
    h.leftOut = leftOut;
    if (rules) h.rules = rules;
    h.data = 'before';
    const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
    const share = hub.share({ side: 2576, only, chosen: () => null, busy: () => true }, async f => {
      sent.push(f.picture.data);
      const upload = Promise.withResolvers<void>();
      uploads.push(upload);
      await upload.promise;
      return true;
    }, () => {});
    try {
      await settle();
      for (let i = 0; !sent.length && i < 10; i++) await tick(100);
      assert.deepEqual(sent, ['before'], name);
      const visit = () => {
        for (const front_pid of stays ? [pid] : [pid, 10]) hub.event('workspace.changed', { reason: 'front_app', front_pid });
        if (!stays) return;
        h.windows = [other, foreground];
        h.front = { front: { windowId: other.window_id, pid, bundleId: other.app_id } } as AttentionSample;
      };
      // It comes to the front and goes; the last picture taken holds it.
      const taken = Date.now();
      h.captured = () => taken + 50;
      h.data = 'between';
      await tick(100);
      if (typed) share.afterInput();
      if (reading) h.onDraw = () => { h.onDraw = () => {}; visit(); };
      else visit();
      uploads[0].resolve();
      await tick(0);
      for (let i = 0; i < (typed ? 6 : 1); i++) await tick(100);
      assert.deepEqual(sent, waits ? ['before'] : ['before', 'between'], name);
      if (!waits) continue;
      h.captured = () => Date.now();
      h.data = 'of now';
      await tick(100);
      assert.deepEqual(sent, ['before', 'of now'], name);
    } finally {
      share.stop();
      for (const upload of uploads) upload.resolve();
      await settle();
    }
  }
});

test('the first picture of whole displays waits for the next one only when an excluded window moved or closed since before the capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const moved = { ...privateWindow, bounds: { x: 300, y: 400, width: 500, height: 300 } };
  for (const [name, then, waits, unread] of [
    ['it stays', [foreground, privateWindow], false],
    ['it moves', [foreground, moved], true],
    ['it closes', [foreground], true],
    ['it closes, and the look before the capture failed', [foreground], true, true],
    ['nothing is excluded, and a window moves', null, false],
    ['nothing is excluded, and the look before the capture failed', null, false, true],
  ] as const) {
    const { h, hub, reader } = fixture(), sent: string[] = [], id = PUSHED_FEED + '2';
    h.displays = [{ id, bounds: right, points: 1920 }];
    if (!then) {
      h.windows = [foreground];
      h.rules = parseBlacklist({});
    }
    if (unread) h.onList = () => { h.panel = true; };
    const taken = Date.now();
    h.captured = () => taken;
    h.data = 'first';
    const open = reader.sources;
    reader.sources = async (...args) => {
      await open(...args);
      h.onList = () => {};
      h.panel = false;
      h.windows = then ? [...then] : [{ ...foreground, bounds: moved.bounds }];
      t.mock.timers.tick(20);
    };
    const share = hub.share({ side: 2576, only: false, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.data); return true; }, () => {});
    try {
      await settle();
      assert.deepEqual(sent, waits ? [] : ['first'], name);
      if (!waits) continue;
      h.captured = () => Date.now();
      h.data = 'second';
      t.mock.timers.tick(100);
      await settle();
      assert.deepEqual(sent, ['second'], name);
    } finally { share.stop(); }
  }
});

test('sharing one window, a small window that keeps changing over it holds no picture back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub } = fixture(), id = PUSHED_FEED + '2';
  let sent = 0;
  h.displays = [{ id, bounds: right, points: 1920 }];
  const share = hub.share({ side: 2576, only: true, chosen: () => null, busy: () => true }, async () => { sent++; return true; }, () => {});
  try {
    for (let n = 0; n < 30; n++) {
      h.windows = [{ ...foreground, pid: 99, window_id: 88, app_id: 'ime', app_name: 'IME', bounds: { x: 50, y: 60, width: 200 + n * 10, height: 30 } }, foreground];
      for (let i = 0; i < 20; i++) { t.mock.timers.tick(10); await settle(); }
    }
    assert.ok(sent > 20, `${sent} in 6 s`);
  } finally { share.stop(); }
});

test('sharing one window of a still screen, a picture cut to the last window too is asked for again, once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { h, hub, reader } = fixture(), id = PUSHED_FEED + '2', sent: (string | undefined)[] = [];
  const other = { ...foreground, pid: 14, window_id: 60, app_id: 'notes', app_name: 'Notes', bounds: { x: 1000, y: 20, width: 800, height: 500 } };
  h.displays = [{ id, bounds: right, points: 1920 }];
  h.windows = [foreground, other];
  h.data = 'first';
  const share = hub.share({ side: 2576, only: true, chosen: () => null, busy: () => true }, async f => { sent.push(f.picture.data); return true; }, () => {});
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  try {
    await settle();
    reader.drawn!(id, Date.now());
    await tick(10);
    Object.assign(h, { captured: () => 1005, data: 'nothing of either window', stale: true, windows: [other, foreground],
      front: { front: { windowId: 60, pid: 14, bundleId: 'notes' } } as AttentionSample });
    for (let i = 0; i < 20 && !h.refreshes; i++) await tick(50);
    assert.deepEqual([h.refreshes, sent.includes('nothing of either window')], [1, false]);
    Object.assign(h, { captured: () => Date.now(), data: 'second', stale: false });
    reader.drawn!(id, Date.now());
    for (let i = 0; i < 10; i++) await tick(50);
    assert.deepEqual([h.refreshes, sent.at(-1)], [1, 'second']);
  } finally { share.stop(); }
});

test('sharing one window, a titled window over it shows only when the system says that it belongs to it', async () => {
  const centred = { x: 190, y: 50, width: 600, height: 300 }, wide = { x: 0, y: 10, width: 980, height: 600 };
  const save = { ...foreground, window_id: 45, title: 'Save', bounds: wide }, ask = { ...save, window_id: 46, title: 'Replace?', bounds: centred };
  for (const [name, over, shown] of [
    ['its own sheet, larger than it', [{ ...save, belongs_to: 42 }], 1],
    ['a sheet of its sheet', [{ ...ask, belongs_to: 45 }, { ...save, belongs_to: 42 }], 2],
    ['a picker of another program that it opened', [{ ...save, belongs_to: 42, pid: 77, app_id: 'picker' }], 1],
    ['a second document that hangs as a sheet would', [{ ...save, belongs_to: null, bounds: centred }], 0],
    ['the same, and the system does not say', [{ ...save, bounds: centred }], 0],
    ["another document's sheet", [{ ...save, belongs_to: 44, bounds: centred }], 0],
    ['two that name each other', [{ ...ask, belongs_to: 45, bounds: wide }, { ...save, belongs_to: 46 }], 0],
  ] as const) {
    const { h, share, requests } = fixture(), sent = Promise.withResolvers<void>();
    h.windows = [...over, foreground];
    const stop = share(async () => sent.resolve(), sent.reject, { only: true });
    try {
      await sent.promise;
      assert.deepEqual(requests[0].allowed, [...over.slice(0, shown).map(w => w.bounds), target], name);
      assert.deepEqual(requests[0].masks, over.slice(shown).map(w => w.bounds), name);
    } finally { stop(); }
  }
});

test('a look at a still screen asks the helper twice, at whole displays and at one window', async () => {
  for (const only of [false, true]) {
    const { h, share } = fixture(), first = Promise.withResolvers<void>();
    const stop = share(async () => { h.still = true; first.resolve(); }, () => {}, { only });
    await first.promise;
    await settle();
    h.ops.length = 0;
    const second = Promise.withResolvers<void>();
    h.onDraw = second.resolve;
    await second.promise;
    stop();
    assert.deepEqual(h.ops, ['windows.list', 'attention.sample']);
  }
});

test('a share that stops while the windows are read asks for no page and moves no capture', async () => {
  const { h, share } = fixture();
  h.rules = parseBlacklist({ domains: ['bank.example'] });
  h.windows = [{ ...foreground, app_id: 'com.google.Chrome', app_name: 'Google Chrome' }];
  let stop = () => {};
  h.onList = () => stop();
  stop = share(async () => {}, () => {});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([h.ops, h.asked], [['windows.list', 'attention.sample'], []]);
});

test('a window that may not be shared is reported once and the share goes on with the next one', async () => {
  const { h, share } = fixture();
  h.front = { front: { windowId: 43, pid: 11, bundleId: 'secret' } } as AttentionSample;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  let lists = 0;
  h.onList = () => { if (++lists === 3) h.front = { front: { windowId: 42, pid: 10, bundleId: 'editor' } } as AttentionSample; };
  const stop = share(async frame => { events.push(frame.target?.windowId); done.resolve(); }, reason => events.push(reason), { only: true });
  try {
    await done.promise;
    assert.deepEqual(events, ['blocked:blacklisted', 42]);
  } finally { stop(); }
});

test('the display the model chose becomes the large view at once with its topmost window as the target, until it is let go', async () => {
  const { h, share } = fixture();
  const mail = { ...foreground, pid: 13, window_id: 52, app_id: 'mail', app_name: 'Mail', bounds: { x: -1200, y: 200, width: 600, height: 400 } };
  h.windows = [{ ...menuBar, bounds: left }, foreground, mail];
  let chosen: typeof left | null = null;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => {
    events.push([frame.screens, frame.target?.windowId, frame.chosen]);
    if (events.length === 1) chosen = left;
    else if (events.length === 2) {
      h.front = { front: { windowId: 52, pid: 13, bundleId: 'mail' } } as AttentionSample;
    } else if (events.length === 3) chosen = null;
    else done.resolve();
  }, reason => events.push(reason), { chosen: () => chosen });
  try {
    await done.promise;
    assert.deepEqual(events, [[[right, left], 42, false], [[left, right], 52, true], [[left, right], 52, true], [[right, left], 52, false]]);
  } finally { stop(); }
});

test('another page in the same browser window is another view', async () => {
  const { h, share } = fixture();
  const chrome = { ...foreground, pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Mail' };
  h.windows = [chrome];
  h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome' } } as AttentionSample;
  h.browserTab = { ok: true, result: { url_host: 'example.com', incognito: false, window_id: 55 } };
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async () => {
    events.push('frame');
    if (events.length > 1) done.resolve();
    h.windows = [Object.assign({}, chrome, { title: 'Other' })];
  }, reason => events.push(reason));
  try {
    await done.promise;
    assert.deepEqual(events, ['frame', 'view_changed', 'frame']);
  } finally { stop(); }
});

/** The bar's own window in front, as a Windows sample names it while the bar has the focus. */
const bar = { front: { windowId: 9, pid: process.pid, bundleId: 'local.agenticcomplex.companion' } } as AttentionSample;

test('the window worked on keeps its last picture while the bar holds the focus and until a newer sample names it again', async () => {
  const chrome = { ...foreground, pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome' };
  for (const [worked, bundleId] of [[chrome, 'com.google.Chrome'], [foreground, 'editor']] as const) {
    const { h, share } = fixture();
    h.windows = [worked];
    h.bar = 9;
    const front = h.front = { front: { windowId: worked.window_id, pid: worked.pid, bundleId } } as AttentionSample;
    h.browserTab = { ok: true, result: { url_host: 'example.com', incognito: false, window_id: 55 } };
    const events: unknown[] = [], done = Promise.withResolvers<void>();
    let back = false;
    const stop = share(async frame => {
      events.push(frame.target?.windowId);
      if (back) return done.resolve();
      if (events.length > 1) return;
      h.panel = true;
      h.front = bar;
      setTimeout(() => { h.panel = false; }, 250);
      setTimeout(() => { back = true; h.front = front; }, 450);
    }, reason => events.push(reason));
    try {
      await done.promise;
      assert.deepEqual([...new Set(events)], [worked.window_id], bundleId);
    } finally { stop(); }
  }
});

test('sharing that begins with the bar in front sends no picture before the window behind it is known', async () => {
  const { h, share } = fixture();
  const editor = h.front, events: unknown[] = [], done = Promise.withResolvers<void>();
  h.panel = true;
  h.bar = 9;
  h.front = bar;
  setTimeout(() => { h.panel = false; }, 150);
  setTimeout(() => { h.front = editor; }, 350);
  const stop = share(async frame => { events.push(frame.target?.windowId); done.resolve(); }, reason => events.push(reason));
  try {
    await done.promise;
    assert.deepEqual(events, [42]);
  } finally { stop(); }
});

test('with a window of hers in front the target is the window worked on, else the topmost one behind', { timeout: 5000 }, async t => {
  const main = { ...foreground, pid: process.pid, window_id: 8, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex' };
  const other = { ...foreground, pid: 14, window_id: 60, app_id: 'notes', app_name: 'Notes' };
  for (const only of [false, true]) {
    const { h, share } = fixture();
    const own = { front: { windowId: 8, pid: process.pid, bundleId: main.app_id } } as AttentionSample;
    h.windows = [menuBar, main, foreground, other];
    h.front = own;
    const targets: unknown[] = [], done = Promise.withResolvers<void>();
    const stop = share(async frame => {
      targets.push(frame.target?.windowId);
      if (targets.length === 1) {
        h.windows = [menuBar, main, other, foreground];
      } else done.resolve();
    }, () => {}, { only });
    t.after(stop);
    await done.promise;
    stop();
    assert.deepEqual(targets, [42, 42], only ? 'window' : 'display');
  }
});

test('the window worked on closing while the bar is in front ends the view at once', async () => {
  const { h, share } = fixture();
  h.bar = 9;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => {
    events.push(frame.target?.windowId);
    h.panel = true;
    h.front = bar;
    h.windows = [privateWindow];
  }, reason => { events.push(reason); setTimeout(done.resolve, 250); });
  try {
    await done.promise;
    assert.deepEqual(events, [42, 'view_changed']);
  } finally { stop(); }
});

test('sharing one window, a click on the bar with that window gone takes no other one', async () => {
  const other = { ...foreground, pid: 14, window_id: 60, app_id: 'notes', app_name: 'Notes', bounds: left };
  const { h, share } = fixture();
  h.bar = 9;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => {
    events.push(frame.target?.windowId);
    h.front = bar;
    if (events.length === 1) h.windows = [other, foreground];
    else h.windows = [other];
  }, reason => { events.push(reason); setTimeout(done.resolve, 250); }, { only: true });
  try {
    await done.promise;
    assert.deepEqual(events, [42, 42, 'view_changed']);
  } finally { stop(); }
});

test('while the lock cannot be read a picture goes out only on a fresh sample', async () => {
  for (const [age, expected] of [[1, 42], [10, 'paused']] as const) {
    const { h, share } = fixture(), first = Promise.withResolvers<unknown>();
    h.probe = false;
    h.front = { ...h.front, ts: Date.now() / 1000 - age };
    const stop = share(async frame => first.resolve(frame.target?.windowId), first.resolve);
    try {
      assert.equal(await first.promise, expected);
    } finally { stop(); }
  }
});

test('a lock or a protected window moving during a read drops the entire composite', async () => {
  for (const lock of [true, false]) {
    const { h, share } = fixture();
    const failed = Promise.withResolvers<string>();
    let sent = 0;
    h.onDraw = () => {
      if (lock) h.locked = true;
      else h.windows = [foreground, { ...privateWindow, bounds: right }];
    };
    const stop = share(async () => { sent++; }, failed.resolve);
    try {
      assert.equal(await failed.promise, lock ? 'paused' : 'view_changed');
      assert.equal(sent, 0);
    } finally { stop(); }
  }
});

test('whole-screen motion hides only her own windows and reads nothing while paused or locked', async () => {
  const { hub, h, motions } = fixture();
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: { x: 1000, y: 600, width: 400, height: 300 } };
  h.windows = [{ ...privateWindow, bounds: target }, foreground];
  try {
    await hub.startMotion('screen', 'two');
    const figure = { pid: 271, windowId: 90, bounds: { x: 1600, y: 640, width: 64, height: 320 } };
    h.avatar = figure;
    h.windows = [{ pid: 271, window_id: 90, app_id: 'player', app_name: 'Player', bounds: right }, ownWin, foreground];
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.at(-1)!.masks, [figure.bounds, ownWin.bounds]);
    h.avatarExcluded = true;
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.at(-1)!.masks, [ownWin.bounds], 'no box over the dancer where the system leaves her out already');

    const beforeCount = motions.length, lists = () => h.ops.filter((op) => op === 'windows.list').length, listed = lists();
    h.paused = true;
    await assert.rejects(hub.motionFrame('screen', WHOLE), { message: 'paused' });
    assert.equal(motions.length, beforeCount);
    assert.equal(lists(), listed, 'paused: no window list, so no title, is read');
    h.paused = false;
    for (const state of [{ locked: true }, { asleep: true }]) {
      h.front = { ...h.front, ...state };
      await assert.rejects(hub.startMotion('screen', 'two'), JSON.stringify(state));
    }
    assert.equal(motions.length, beforeCount);
  } finally { hub.stopMotion(); }
});

test('only what the user excluded is masked: no built-in entry, no private window and no page that cannot be read', async () => {
  const at = (n: number) => ({ x: n * 200, y: 0, width: 180, height: 200 });
  const pages = [['docs.com', null], ['docs.com', false], ['', null], ['docs.com', true], ['bank.com', true], [null, null], ['pay.com', false]] as const;
  const apps = ['com.tencent.xinWeChat', 'secret'].map((app_id, i) => ({ ...foreground, pid: 30 + i, window_id: 80 + i, app_id, bounds: at(7 + i) }));
  const { h, share, requests } = fixture();
  h.windows = [...pages.map((_, i) => ({ ...foreground, pid: 12 + i, window_id: 60 + i, app_id: i % 2 ? 'com.google.Chrome' : 'com.apple.Safari', app_name: 'Browser', title: `Page ${i}`,
    bounds: at(i) })), ...apps];
  h.rules = parseUserEntries({ bundle_ids: ['com.tencent.xinWeChat', 'secret'], domains: ['pay.com', 'bank.com'],
    defaults_offered: { bundle_ids: ['com.tencent.xinWeChat'], domains: ['pay.com'] } });
  h.browserTab = id => ({ ok: true, result: { url_host: pages[Number(id) - 60]![0], incognito: pages[Number(id) - 60]![1], window_id: id } });
  const first = Promise.withResolvers<void>();
  const stop = share(async () => first.resolve(), first.reject);
  try {
    await first.promise;
    assert.deepEqual(requests.map(r => r.masks), [[at(4), at(8)]]);
  } finally { stop(); }
});

test('a page is asked for only where the user excluded a site, and never one that cannot show', async () => {
  const chrome = (id: number, bounds: typeof target) => ({ ...foreground, pid: 12, window_id: id, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Page', bounds });
  for (const [domains, only, asks] of [[[], false, []], [['bank.com'], true, []], [['bank.com'], false, [56, 56]]] as const) {
    const { h, share } = fixture(), asked: unknown[] = [];
    h.windows = [foreground, chrome(55, { x: 20, y: 30, width: 400, height: 300 }), chrome(56, { x: 1100, y: 20, width: 500, height: 400 })];
    h.rules = parseBlacklist({ domains });
    h.browserTab = id => { asked.push(id); return { ok: true, result: { url_host: null, incognito: null, window_id: null } }; };
    const first = Promise.withResolvers<void>();
    const stop = share(async () => first.resolve(), first.reject, { only });
    try {
      await first.promise;
      assert.deepEqual(asked, asks);
    } finally { stop(); }
  }
});

test('a page shows under a see-through sheet over the whole screen, as another copy of this app has', async () => {
  const { h, share, requests } = fixture();
  h.windows = [{ ...foreground, pid: 13, window_id: 70, app_id: 'local.agenticcomplex.companion', layer: 25, bounds: right }, foreground,
    { ...foreground, pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: { x: 1100, y: 20, width: 500, height: 400 } }];
  h.rules = parseBlacklist({ domains: ['bank.com'] });
  const first = Promise.withResolvers<void>();
  const stop = share(async () => first.resolve(), first.reject);
  try {
    await first.promise;
    assert.deepEqual([requests[0].masks, h.asked.at(-1)], [[], []], 'neither masked nor left out of the capture');
  } finally { stop(); }
});

test('an unchanged browser page is asked for its tab only for a picture that leaves; a tab turned to an excluded site lets none out', async () => {
  const chrome = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Page', bounds: target, alpha: 1 };
  const page = (host: string, incognito: boolean) => ({ ok: true as const, result: { url_host: host, incognito, window_id: 55 } });
  for (const next of [null, page('blocked.example', false)]) {
    const { h, share, requests } = fixture();
    h.windows = [chrome];
    h.rules = parseBlacklist({ domains: ['blocked.example'] });
    h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome', title: 'Page' } } as AttentionSample;
    h.browserTab = page('example.com', false);
    const done = Promise.withResolvers<number[]>(), asked = () => h.ops.filter(op => op === 'browser.front_tab').length;
    let sent = 0, reads = 0;
    h.onDraw = () => {
      if (requests.length === 2) { h.still = true; reads = asked(); }
      if (requests.length === 6) {
        assert.equal(asked(), reads, 'a still screen asks nothing');
        if (next) h.browserTab = next;
        h.still = false;
      }
      if (requests.length === 7) done.resolve([sent, asked() - reads]);
    };
    const stop = share(async () => { sent++; }, reason => { if (reason !== 'view_changed') done.reject(new Error(reason)); });
    try {
      assert.deepEqual(await done.promise, next ? [1, 2] : [2, 1]);
    } finally { stop(); }
  }
});

test('a browser\'s drop-down list in front shows with its page, and both are hidden with an excluded one', async () => {
  const page = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Form', bounds: target, alpha: 1 };
  const list = { ...page, window_id: 56, title: '', bounds: { ...target, width: 200, height: 100 } };
  for (const host of ['example.com', 'blocked.example']) {
    const { h, share, requests } = fixture();
    h.windows = [list, page];
    h.rules = parseBlacklist({ domains: ['blocked.example'] });
    h.front = { front: { windowId: 56, pid: 12, bundleId: 'com.google.Chrome' } } as AttentionSample;
    h.browserTab = id => ({ ok: true, result: id === 55 ? { url_host: host, incognito: false, window_id: 55 } : { url_host: null, incognito: null, window_id: null } }) as Tab;
    const done = Promise.withResolvers<number | null>();
    const stop = share(async f => { done.resolve(f.target?.windowId ?? null); }, reason => { if (reason !== 'view_changed') done.reject(new Error(reason)); });
    try {
      assert.equal(await done.promise, host === 'example.com' ? 55 : null);
      assert.equal(requests[0].masks.length, host === 'example.com' ? 0 : 2);
    } finally { stop(); }
  }
});

test('a refused window behind an allowed one is masked only where it shows, left out once the capture leaves it out', async () => {
  const { h, hub, share, requests } = fixture();
  const behind = { pid: 12, window_id: 44, app_id: 'other', app_name: 'Other', bounds: { x: -2, y: 38, width: 1924, height: 1042 } };
  h.rules = parseBlacklist({ bundle_ids: ['other'] });
  h.windows = [foreground, behind];
  const masked = (masks: typeof target[], x: number, y: number) =>
    masks.some(m => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
  let frames = 0;
  const done = Promise.withResolvers<void>();
  const stop = share(async () => {
    frames++;
    if (frames === 1) h.windows = [behind, foreground];
    else if (frames === 2) h.leftOut = [44];
    else done.resolve();
  }, done.reject);
  try {
    await done.promise;
    const under = requests[0].masks;
    assert.equal(masked(under, 490, 290), false, 'the allowed window stays visible');
    assert.equal(masked(under, 490, 555), false, 'its edges too');
    assert.equal(masked(under, 12, 558), true, 'its rounded corners show what is behind');
    assert.equal(masked(under, 1500, 800), true, 'the rest of the refused window stays masked');
    assert.equal(masked(under, 980, 300), true);
    assert.equal(masked(requests[1].masks, 490, 290), true, 'a refused window in front covers the allowed one');
    assert.deepEqual(h.asked.at(-1), [44], 'the capture is asked to leave the refused window out');
    assert.deepEqual(requests.at(-1)!.masks, [], 'a window the picture leaves out needs no mask');
    assert.equal(await hub.control({ frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 }), null,
      'control never reuses the desktop over a refused window');
  } finally { stop(); }
});

test('a window in front that floats or is not given as opaque may be see-through: the refused window behind it is masked whole', async () => {
  for (const over of [{ alpha: .85 }, { alpha: undefined }, { alpha: 1, layer: 25 }]) {
    const { h, share, requests } = fixture();
    const behind = { pid: 12, window_id: 44, app_id: 'other', app_name: 'Other', bounds: { x: -2, y: 38, width: 1924, height: 1042 } };
    h.rules = parseBlacklist({ bundle_ids: ['other'] });
    h.windows = [Object.assign({}, foreground, over), behind];
    const first = Promise.withResolvers<void>();
    const stop = share(async () => first.resolve(), first.reject);
    try {
      await first.promise;
      assert.deepEqual(requests[0].masks, [behind.bounds], JSON.stringify(over));
    } finally { stop(); }
  }
});

test('whole-screen motion drops a picture when her windows moved during the read and sends the next, drawn under where they are now', async () => {
  const { hub, h, motions } = fixture();
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: { x: 1000, y: 600, width: 400, height: 300 } };
  h.windows = [ownWin, foreground];
  try {
    await hub.startMotion('screen', 'two');
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.map(m => m.masks), [[ownWin.bounds]], 'a window that stayed: one read');
    const moved = { ...ownWin.bounds, x: 1200 };
    h.onMotion = () => {
      h.onMotion = () => {};
      h.windows = [{ ...ownWin, bounds: moved }, foreground];
    };
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.slice(1).map(m => m.masks), [[ownWin.bounds], [moved]]);
  } finally { hub.stopMotion(); }
});

test('she hidden, the screen is not shared and no window title is read; do not disturb leaves the sharing alone', async () => {
  for (const hidden of [true, false]) {
    const { h, share } = fixture();
    h.hidden = hidden;
    h.paused = true;
    const ended = Promise.withResolvers<string>();
    const stop = share(async () => ended.resolve('frame'), (reason) => ended.resolve(reason));
    try {
      assert.equal(await ended.promise, hidden ? 'paused' : 'frame');
      assert.equal(h.ops.includes('windows.list'), !hidden);
    } finally { stop(); }
  }
});

test('only windows in the latest successful refresh can start a live follow', async (t) => {
  const fake = 'export const desktopCapturer = {}, systemPreferences = {}, BrowserWindow = { getAllWindows: () => [] };';
  const hooks = registerHooks({ resolve: (id, context, next) => id === 'electron'
    ? { url: 'data:text/javascript,' + encodeURIComponent(fake), shortCircuit: true } : next(id, context) });
  t.after(() => hooks.deregister());
  const { desktopCapturer, systemPreferences } = await import('electron');
  const { MocapLive } = await import('../src/main/stream/mocap.ts');
  const { h, hub } = fixture();
  let enabled = true;
  const link = { hidden: false, avatarWindowNumber: null, following: false, sendLivePose: () => true };
  const live = new MocapLive({ frames: hub, link, enabled: () => enabled, changed() {} });
  const source = (id: string) => ({ id, name: id, thumbnail: { isEmpty: () => true } });
  const slow = Promise.withResolvers<ReturnType<typeof source>[]>();
  const old = 'window:42:0', fresh = 'window:43:0';
  Object.assign(desktopCapturer, { getSources: () => slow.promise });
  const first = live.listSources();
  Object.assign(desktopCapturer, { getSources: async () => [source(fresh)] });
  await live.listSources();
  slow.resolve([source(old)]);
  await first;
  await assert.rejects(live.start('a', old));
  await live.start('b', fresh);
  live.stop('b');
  h.onList = () => {
    enabled = false;
    live.clearSources();
    enabled = true;
  };
  assert.deepEqual(await live.listSources(), []);
  await assert.rejects(live.start('c', fresh));
  h.onList = () => {};
  await live.listSources();
  // Electron says no more than this whatever the cause.
  Object.assign(desktopCapturer, { getSources: async () => { throw new Error('Failed to get sources.'); } });
  for (const [grant, code] of [['denied', 'permission_denied'], ['granted', 'capture_unavailable']] as const) {
    Object.assign(systemPreferences, { getMediaAccessStatus: (kind: string) => (kind === 'screen' ? grant : 'unknown') });
    await assert.rejects(live.listSources(), { code });
  }
  await assert.rejects(live.start('d', fresh));
  h.paused = true;
  assert.deepEqual(await live.listSources(), [], 'paused, no picture of a window is taken for the list');

  // A follow under way has her body only while agentd says so, and however it ends she is free.
  const reads: boolean[] = [];
  for (const step of [() => live.setActive(true), () => live.setHeld(true), () => live.setHeld(false), () => live.setHeld(true), () => live.setActive(false)]) {
    step();
    reads.push(link.following);
  }
  assert.deepEqual(reads, [false, true, false, true, false]);
});

/** How far apart, in ms, motionFrame says the pictures captured at `times` (s) of a window are, from the second on. */
async function motionGaps(times: number[]): Promise<number[]> {
  const { hub, h } = fixture(), given: { time: number; dt: number }[] = [];
  try {
    await hub.startMotion('screen', 'two');
    for (const time of times) {
      h.time = time * 1000;
      given.push(await hub.motionFrame('screen', WHOLE));
    }
  } finally { hub.stopMotion(); }
  given.slice(1).forEach((g, i) => assert.ok(Math.abs(g.time - given[i].time - g.dt) < 1e-9 && g.dt > 0));
  return given.slice(1).map(g => g.dt * 1000);
}

test('a video of 24 or 25 pictures a second, which a display shows early and late by turns, has the even times it was made with', async () => {
  const pictures = Array.from({ length: 72 }, (_, i) => i), shown = (t: number) => 1 + Math.ceil(t * 60 - 1e-6) / 60;
  for (const fps of [24, 25]) {
    const gaps = await motionGaps(pictures.map(i => shown(i / fps)));
    assert.ok(gaps.slice(24).every(gap => Math.abs(gap - 1000 / fps) < 3), JSON.stringify(gaps));
    const some = pictures.filter(i => i % 9 !== 4), skipped = await motionGaps(some.map(i => shown(i / fps)));
    assert.ok(skipped.every((gap, i) => i < 24 || Math.abs(gap - (some[i + 1] - some[i]) * 1000 / fps) < 3), JSON.stringify(skipped));
  }
});

test('pictures as often as the display is drawn, those of a steady video and those after a pause keep the times they were captured at', async () => {
  const every = Array.from({ length: 60 }, (_, i) => 1 + i / 60), some = every.filter((_, i) => i % 7 !== 3 && i % 5 !== 2);
  for (const times of [every, some, every.filter((_, i) => i % 2 === 0), [1, 1 + 2 / 60, 1 + 5 / 60, 1 + 7 / 60, 2, 2 + 3 / 60]]) {
    const gaps = await motionGaps(times);
    gaps.forEach((gap, i) => assert.ok(Math.abs(gap - (times[i + 1] - times[i]) * 1000) < .01, `${i}: ${gap}`));
  }
});

test('the motion sources are not offered when observation pauses or the screen locks while the window list is read', async () => {
  const raw = [{ id: 'screen:1:0', name: 'Display 1', kind: 'screen' as const, thumbnailDataUrl: 'data:image/png;base64,SCREEN' }];
  for (const change of ['none', 'paused', 'locked', 'asleep'] as const) {
    const { h, hub } = fixture();
    h.onList = () => {
      if (change === 'paused') h.paused = true;
      else if (change !== 'none') h.front = { ...h.front, [change]: true };
    };
    assert.deepEqual(await hub.filterMotionSources(raw, []), change === 'none' ? raw : [], change);
  }
});

test('the motion sources offered leave out only her own windows, and none is offered while paused', async () => {
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: target };
  const { h, hub } = fixture();
  h.windows = [foreground, privateWindow, ownWin];
  const raw = [
    { id: 'screen:1:0', name: 'Display 1', kind: 'screen' as const, thumbnailDataUrl: 'data:image/png;base64,SCREEN' },
    { id: 'window:42:0', name: 'Editor', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,ED' },
    { id: 'window:43:0', name: 'Secret', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,SEC' },
    { id: 'window:44:0', name: 'Agentic Complex', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,FOLDER' },
    { id: 'window:78:0', name: '', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,OVERLAY' },
    { id: 'window:77:0', name: 'Own', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,OWN' },
  ];
  assert.deepEqual(await hub.filterMotionSources(raw, ['window:78:1']), raw.slice(0, 4));
  h.paused = true;
  assert.deepEqual(await hub.filterMotionSources(raw, []), []);
});
