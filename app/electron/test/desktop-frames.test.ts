import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parseBlacklist, type AttentionSample } from '../src/common/attention.ts';
import { PUSHED_FEED, type MotionRequest, type Part, type RenderRequest, type Mask } from '../src/common/capture.ts';
import { barFocusSafe, focusClear, FrameHub, type DesktopFrame, type ShareOptions } from '../src/main/stream/frames.ts';
import { settle } from './wait.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';

const left = { x: -1280, y: 100, width: 1280, height: 800 };
const right = { x: 0, y: 0, width: 1920, height: 1080 };
const target = { x: 10, y: 20, width: 960, height: 540 };
const foreground = { pid: 10, window_id: 42, app_id: 'editor', app_name: 'Editor', bounds: target, layer: 0 as number | undefined, alpha: 1 as number | undefined };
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
  const h = { cursor: right, panel: false, locked: false, paused: false, hidden: false, frame: 1, focusClear: true as boolean | null, stopped: 0, windows: [foreground, privateWindow], drawing: 0,
    avatar: null as DesktopFrame['target'], leftOut: [] as number[], maskedWindows: [] as (number | undefined)[][], asked: [] as number[][], onDraw: () => {}, captured: () => Date.now(), steady: 0, still: false, data: '', onList: () => {}, onMotion: () => {}, focused: null as Record<string, unknown> | null,
    rules: parseBlacklist({ bundle_ids: ['secret'] }), screenReads: 0, secure: (): boolean | null => false,
    displays: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }], ops: [] as string[], avatarExcluded: false, shares: [] as boolean[],
    screens: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }],
    front: { front: { windowId: 42, pid: 10, bundleId: 'editor' } } as AttentionSample, bar: null as number | null,
    browserTab: { ok: true, result: { url_host: 'example.com', incognito: false } } as Tab | ((windowId: unknown) => Tab | Promise<Tab>) };
  const reader: ConstructorParameters<typeof FrameHub>[0]['reader'] = {
    async sources(ids) { tracks.push(ids); },
    stopDesktop() {},
    steady: () => h.steady,
    drawn: null,
    async read(req) {
      h.maskedWindows.push(req.masks.map(m => m.windowId));
      requests.push({ ...req, masks: places(req.masks) });
      h.onDraw();
      if (h.still && !req.force) return null;
      return { data: h.data || req.purpose, width: 2560, height: 864, at: h.captured() };
    },
    async motion(req) { motions.push({ ...req, masks: places(req.masks) }); h.onMotion(); return { jpeg: MOTION, at: Date.now(), time: h.frame }; },
    dispose: () => h.stopped++,
  };
  const hub = new FrameHub({
    reader,
    cursorScreen: () => h.cursor,
    displays: async () => h.displays,
    screens: async () => { h.screenReads++; return h.screens; },
    helper: { request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
      h.ops.push(op);
      if (op === 'windows.list') {
        const windows = [...h.windows];
        h.onList();
        return { ok: true, result: { windows } };
      }
      if (op === 'browser.front_tab') return typeof h.browserTab === 'function' ? h.browserTab(params.window_id) : h.browserTab;
      if (op === 'ax.focused' && h.focused) return { ok: true, result: h.focused };
      return { ok: true, result: { focus_clear: h.focusClear, secure_input: op === 'attention.sample' ? h.secure() : false, locked: h.locked } };
    } },
    ownPids: () => [process.pid, 271], drawing: () => h.drawing, avatar: () => h.avatar, uncaptured: ids => { h.asked.push(ids); return ids.filter(id => h.leftOut.includes(id)); }, avatarExcluded: () => h.avatarExcluded, sharing: on => { h.shares.push(on); }, panelBounds, panelWindow: () => h.bar,
    panelFocused: () => h.panel, paused: () => h.paused, hidden: () => h.hidden,
    blacklist: () => h.rules,
    front: () => h.front,
  });
  /** Shares until its `stop`; pictures come at a request's pace. */
  const share = (send: (frame: DesktopFrame) => Promise<void>, failed: (reason: string) => void, over: Partial<ShareOptions> = {}) =>
    hub.share({ side: 2560, only: false, chosen: () => null, busy: () => true, ...over },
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
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(sent.length, 2);
    assert.ok(sent[1] >= 1310, `with no newer one since, it is the screen as it is now: ${sent}`);
    assert.equal(requests.at(-1)?.force, false);
    share.afterInput();
    h.onDraw = () => { h.focusClear = false; };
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
  const drawn = async () => { reader.drawn?.(); await settle(); };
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

test('two displays, a track of its own for pose and a native-scale window crop for control', async () => {
  const { hub, h, share, requests, motions } = fixture();
  const first = Promise.withResolvers<DesktopFrame>();
  const stop = share(async f => first.resolve(f), first.reject);
  try {
    const d = await first.promise;
    assert.deepEqual(d.screens, [right, left], 'the display under the pointer first');
    assert.deepEqual(requests[0].masks, [left]);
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

test('secure input the helper does not know is asked once more; only a known false lets a desktop or window frame out', async () => {
  const entries: [string, (h: ReturnType<typeof fixture>) => Promise<boolean>][] = [
    ['desktop frame', async ({ share }) => {
      const first = Promise.withResolvers<boolean>();
      const stop = share(async () => first.resolve(true), () => first.resolve(false));
      try { return await first.promise; } finally { stop(); }
    }],
    ['window frame check', async ({ h }) => focusClear({ request: async (): Promise<FakeAnswer> => ({ ok: true, result: {
      focus_clear: true, locked: false, secure_input: h.secure() } }) })],
    ['window frame check from the panel', async ({ h }) => barFocusSafe({ request: async (op: string): Promise<FakeAnswer> => op === 'ax.focused'
      ? { ok: true, result: { app_pid: 271, focus: { pid: 271 } } }
      : { ok: true, result: { focus_clear: true, locked: false, secure_input: h.secure() } } }, [271])],
  ];
  const wrong: string[] = [];
  for (const { answers, known } of SECURE_READINGS) {
    for (const [entry, leaves] of entries) {
      const f = fixture();
      f.h.secure = secureAnswers(answers);
      if (await leaves(f) !== known) wrong.push(`${entry} ${JSON.stringify(answers)}`);
    }
  }
  assert.deepEqual(wrong, [], `${wrong.length} of ${SECURE_READINGS.length * entries.length} combinations`);
});

test('focus returning from the collaboration panel discards the interrupted frame and checks again', async () => {
  const { h, share, requests } = fixture();
  const ready = Promise.withResolvers<void>(), events: string[] = [];
  h.onDraw = () => {
    if (requests.length === 1) {
      h.panel = true;
      h.focusClear = false;
      setTimeout(() => { h.panel = false; h.focusClear = true; }, 24);
    } else if (requests.length === 3) h.focusClear = false;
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
      h.frame++;
    }, reason => events.push(reason), { busy: () => busy });
    try {
      await done.promise;
      assert.deepEqual(events, busy ? [[right, left], [right, left]] : [[right, left], 'view_changed', [left, right]]);
      assert.deepEqual(requests.map(r => r.tiles.map(t => t.id)), [['two', 'one'], busy ? ['two', 'one'] : ['one', 'two']]);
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
    assert.deepEqual(requests.map(r => [r.allowed, r.masks]), [[[target], [over.bounds]], [[menu.bounds, target], [over.bounds]]]);
  } finally { stop(); }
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
  const { hub, h, share } = fixture();
  const mail = { ...foreground, pid: 13, window_id: 52, app_id: 'mail', app_name: 'Mail', bounds: { x: -1200, y: 200, width: 600, height: 400 } };
  h.windows = [{ ...menuBar, bounds: left }, foreground, mail];
  let chosen: typeof left | null = null;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => {
    events.push([frame.screens, frame.target?.windowId, frame.chosen]);
    if (events.length === 1) chosen = left;
    else if (events.length === 2) {
      assert.equal(hub.behind({ pid: 13, windowId: 52 }), true);
      h.front = { front: { windowId: 52, pid: 13, bundleId: 'mail' } } as AttentionSample;
      assert.equal(hub.behind({ pid: 13, windowId: 52 }), false);
      h.frame++;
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
    h.focused = { focus: { pid: process.pid }, app_pid: process.pid };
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
  h.focused = { focus: { pid: process.pid }, app_pid: process.pid };
  setTimeout(() => { h.panel = false; }, 150);
  setTimeout(() => { h.front = editor; }, 350);
  const stop = share(async frame => { events.push(frame.target?.windowId); done.resolve(); }, reason => events.push(reason));
  try {
    await done.promise;
    assert.deepEqual(events, [42]);
  } finally { stop(); }
});

test('with a window of hers in front the target is the window worked on, else the topmost one behind, and may be brought forward', { timeout: 5000 }, async t => {
  const main = { ...foreground, pid: process.pid, window_id: 8, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex' };
  const other = { ...foreground, pid: 14, window_id: 60, app_id: 'notes', app_name: 'Notes' };
  for (const only of [false, true]) {
    const { hub, h, share } = fixture();
    const editor = h.front, own = { front: { windowId: 8, pid: process.pid, bundleId: main.app_id } } as AttentionSample;
    h.windows = [menuBar, main, foreground, other];
    h.front = own;
    const targets: unknown[] = [], done = Promise.withResolvers<void>();
    const stop = share(async frame => {
      targets.push(frame.target?.windowId);
      if (targets.length === 1) {
        assert.equal(hub.behind({ pid: 10, windowId: 42 }), true);
        assert.equal(hub.behind({ pid: 14, windowId: 60 }), false);
        h.front = editor;
        assert.equal(hub.behind({ pid: 10, windowId: 42 }), false);
        h.front = own;
        h.windows = [menuBar, main, other, foreground];
        h.frame++;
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
  h.focused = { focus: { pid: process.pid }, app_pid: process.pid };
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

test('a password focus appearing during capture discards the desktop and the control crop and leaves motion alone', async () => {
  const { h, hub, share } = fixture();
  await hub.startMotion('pose', 'two');
  const failed = Promise.withResolvers<string>();
  h.onDraw = () => { h.focusClear = false; };
  const stop = share(async () => { failed.reject(new Error('private desktop escaped')); }, failed.resolve);
  try {
    assert.equal(await failed.promise, 'paused');
    assert.equal(await hub.control({ frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 }), null);
    assert.equal((await hub.motionFrame('pose', WHOLE)).jpeg, MOTION);
  } finally { stop(); hub.stopMotion(); }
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

test('the browser in front shows on the desktop only by a tab answer that names its window: another window, null or none hides it', async () => {
  const chrome = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: target, alpha: 1 };
  for (const [named, shown] of [[55, true], [56, false], [null, false], [undefined, false]] as const) {
    const { h, share, requests } = fixture();
    h.windows = [chrome, privateWindow];
    h.rules = parseBlacklist({ bundle_ids: ['secret'] });
    h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome' } } as AttentionSample;
    h.browserTab = { ok: true, result: { url_host: 'example.com', incognito: false, ...named === undefined ? {} : { window_id: named } } };
    const first = Promise.withResolvers<DesktopFrame>();
    const stop = share(async f => first.resolve(f), first.reject);
    try {
      const d = await first.promise;
      assert.deepEqual(requests[0].masks, shown ? [left] : [target, left], `window_id ${named}`);
      assert.deepEqual(d.target, shown ? { pid: 12, windowId: 55, bounds: target } : null, `window_id ${named}`);
    } finally { stop(); }
  }
});

test('every browser window on the desktop shows by its own page: only a private, an excluded or an unread one stays masked', async () => {
  const { h, share, requests } = fixture();
  const at = (n: number) => ({ x: n * 300, y: 0, width: 280, height: 200 });
  const pages = [['docs.com', null], ['docs.com', false], ['', null], ['docs.com', true], ['bank.com', null], [null, null]] as const;
  h.windows = pages.map((_, i) => ({ pid: 12 + i, window_id: 60 + i, app_id: i % 2 ? 'com.google.Chrome' : 'com.apple.Safari', app_name: 'Browser', title: `Page ${i}`,
    bounds: at(i), alpha: 1 }));
  h.rules = parseBlacklist({ domains: ['bank.com'] });
  h.browserTab = id => ({ ok: true, result: { url_host: pages[Number(id) - 60]![0], incognito: pages[Number(id) - 60]![1], window_id: id } });
  const second = Promise.withResolvers<DesktopFrame>(), lost: string[] = [];
  let sent = 0;
  const stop = share(async f => { if (++sent === 2) second.resolve(f); }, reason => lost.push(reason));
  try {
    await second.promise;
    assert.deepEqual(requests.map(r => r.masks), [pages.map((_, i) => at(i)), [at(3), at(4), at(5)]]);
    assert.deepEqual(lost, [], 'a page read behind the window worked on is no other view');
  } finally { stop(); }
});

test('a picture waits for no browser behind the window worked on, and one that cannot show is not asked', async () => {
  const chrome = (id: number, bounds: typeof target) => ({ ...foreground, pid: 12, window_id: id, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Page', bounds });
  const beside = { x: 1100, y: 20, width: 500, height: 400 };
  for (const [only, asks] of [[true, []], [false, [56]]] as const) {
    const { h, share, requests } = fixture(), asked: unknown[] = [];
    h.windows = [foreground, chrome(55, { x: 20, y: 30, width: 400, height: 300 }), chrome(56, beside)];
    h.browserTab = id => { asked.push(id); return new Promise(() => {}); };
    const second = Promise.withResolvers<void>();
    let sent = 0;
    const stop = share(async () => { if (++sent === 2) second.resolve(); h.frame++; }, second.reject, { only });
    const late = setTimeout(() => second.reject(new Error('the picture waits')), 2000);
    try {
      await second.promise;
      assert.deepEqual(asked, asks);
      if (!only) assert.ok(requests.every(r => r.masks.some(m => m.x === beside.x)), 'masked until it is read');
    } finally { clearTimeout(late); stop(); }
  }
});

test('an unchanged browser page is asked for its tab only for a picture that leaves; a tab turned private or excluded lets none out', async () => {
  const chrome = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', title: 'Page', bounds: target, alpha: 1 };
  const page = (host: string, incognito: boolean) => ({ ok: true as const, result: { url_host: host, incognito, window_id: 55 } });
  for (const next of [null, page('example.com', true), page('blocked.example', false)]) {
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

test('a window in front that the helper does not give as opaque leaves the refused window behind it masked whole', async () => {
  for (const alpha of [.85, undefined]) {
    const { h, share, requests } = fixture();
    const behind = { pid: 12, window_id: 44, app_id: 'other', app_name: 'Other', bounds: { x: -2, y: 38, width: 1924, height: 1042 } };
    h.rules = parseBlacklist({ bundle_ids: ['other'] });
    h.windows = [Object.assign({}, foreground, { alpha }), behind];
    const first = Promise.withResolvers<void>();
    const stop = share(async () => first.resolve(), first.reject);
    try {
      await first.promise;
      assert.deepEqual(requests[0].masks, [behind.bounds], `alpha ${alpha}`);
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

test('a focus nobody could read, as in a browser just opened, stops no picture', async () => {
  const { h, share } = fixture();
  h.focusClear = null;
  const seen = Promise.withResolvers<unknown>();
  const stop = share(async frame => { seen.resolve(frame.target?.windowId); }, seen.resolve);
  try { assert.equal(await seen.promise, 42); } finally { stop(); }
});

test('a field that hides what is typed stops the pictures, not the share: they go on once the focus leaves it', async () => {
  const { h, share } = fixture();
  h.focusClear = false;
  const events: unknown[] = [], done = Promise.withResolvers<void>();
  const stop = share(async frame => { events.push(frame.target?.windowId); done.resolve(); }, reason => {
    events.push(reason);
    setTimeout(() => { h.focusClear = true; }, 250);
  });
  try {
    await done.promise;
    assert.deepEqual(events, ['paused', 42]);
    assert.equal(h.stopped, 0);
  } finally { stop(); }
});

test('only windows in the latest successful refresh can start a live follow', async (t) => {
  const fake = 'export const desktopCapturer = {}, BrowserWindow = { getAllWindows: () => [] };';
  const hooks = registerHooks({ resolve: (id, context, next) => id === 'electron'
    ? { url: 'data:text/javascript,' + encodeURIComponent(fake), shortCircuit: true } : next(id, context) });
  t.after(() => hooks.deregister());
  const { desktopCapturer } = await import('electron');
  const { MocapLive } = await import('../src/main/stream/mocap.ts');
  const { h, hub } = fixture();
  let enabled = true;
  const live = new MocapLive({ frames: hub, link: { hidden: false, avatarWindowNumber: null, following: false, sendLivePose: () => true },
    enabled: () => enabled, changed() {} });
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
  Object.assign(desktopCapturer, { getSources: async () => { throw new Error('offline'); } });
  await assert.rejects(live.listSources());
  await assert.rejects(live.start('d', fresh));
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
