import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBlacklist, type AttentionSample } from '../src/common/attention.ts';
import { type RenderRequest, project, desktopLayout, withinView } from '../src/common/capture.ts';
import { FrameHub, type DesktopFrame } from '../src/main/stream/frames.ts';

const left = { x: -1280, y: 100, width: 1280, height: 800 };
const right = { x: 0, y: 0, width: 1920, height: 1080 };
const target = { x: 10, y: 20, width: 960, height: 540 };
const foreground = { pid: 10, window_id: 42, app_id: 'editor', app_name: 'Editor', bounds: target };
const privateWindow = { pid: 11, window_id: 43, app_id: 'secret', app_name: 'Secret', bounds: left };

function fixture(open?: (fps: number) => Promise<void>, panelBounds?: () => typeof target | null) {
  const requests: RenderRequest[] = [], tracks: string[][] = [], owners: (number | null)[] = [];
  const h = { cursor: right, panel: false, locked: false, paused: false, focusClear: true, stopped: 0, windows: [foreground, privateWindow], drawing: 0,
    avatar: null as DesktopFrame['target'], leftOut: [] as number[], asked: [] as number[][], onDraw: () => {}, onList: () => {}, focused: null as Record<string, unknown> | null,
    rules: parseBlacklist({ mode: 'deny', bundle_ids: ['secret'] }), screenReads: 0,
    displays: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }],
    screens: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }],
    front: { front: { windowId: 42, pid: 10, bundleId: 'editor' } } as AttentionSample,
    browserTab: { ok: true, result: { url_host: 'example.com', incognito: false } } as { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string } } };
  const hub = new FrameHub({
    reader: {
      async sources(ids, fps, owner) { tracks.push(ids); owners.push(owner); await open?.(fps); },
      async read(req) {
        if ('avc' in req) return { ...req, data: 'decoded' };
        requests.push(req);
        h.onDraw();
        return { data: req.purpose, width: 2560, height: 864, at: Date.now(), change: 1 };
      },
      dispose: () => h.stopped++,
    },
    cursorScreen: () => h.cursor,
    displays: async () => h.displays,
    screens: async () => { h.screenReads++; return h.screens; },
    helper: { request: async op => {
      if (op === 'windows.list') {
        const windows = [...h.windows];
        h.onList();
        return { ok: true, result: { windows } };
      }
      if (op === 'browser.front_tab') return h.browserTab;
      if (op === 'ax.focused' && h.focused) return { ok: true, result: h.focused };
      return { ok: true, result: { focus_clear: h.focusClear, secure_input: false, locked: h.locked } };
    } },
    ownPids: () => [process.pid, 271], drawing: () => h.drawing, avatar: () => h.avatar, uncaptured: ids => { h.asked.push(ids); return ids.filter(id => h.leftOut.includes(id)); }, panelBounds,
    panelFocused: () => h.panel, paused: () => h.paused,
    blacklist: () => h.rules,
    front: () => h.front,
  });
  return { hub, h, tracks, requests, owners };
}

test('two displays, one shared source for pose and a native-scale window crop for control', async () => {
  const { hub, h, tracks, requests } = fixture();
  const first = Promise.withResolvers<DesktopFrame>();
  const stop = hub.share(60, 2560, async f => first.resolve(f), first.reject);
  try {
    const d = await first.promise;
    assert.deepEqual(d.bounds, { x: -1280, y: 0, width: 3200, height: 1080 });
    assert.deepEqual(project(left, d.bounds, d.picture.width, d.picture.height), { x: 0, y: 80, width: 1024, height: 640 });
    assert.deepEqual(requests[0].masks, [left]);
    await hub.startMotion('follow', 'two');
    assert.deepEqual(tracks.at(-1), ['one', 'two']);
    await hub.motionFrame('follow');
    const pose = requests.at(-1)!;
    assert.deepEqual(pose.tiles.map(s => s.id), ['two']);
    assert.equal(pose.side, 512);
    const active = { frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 };
    assert.equal(await hub.control(active), 'control');
    assert.deepEqual(requests.at(-1)?.crop, target);
    h.windows.unshift({ ...privateWindow, bounds: target });
    assert.equal(await hub.control(active), null, 'a covered window cannot reuse the desktop');
    stop();
    assert.equal(h.stopped, 0, 'stopping collaboration leaves the selected motion source');
    assert.equal((await hub.motionFrame('follow')).data, 'motion');
    hub.stopMotion('follow');
    assert.equal(h.stopped, 1);
    await assert.rejects(hub.motionFrame('follow'));
  } finally { stop(); hub.stopMotion(); }
});

test('focus returning from the collaboration panel discards the interrupted frame and checks again', async () => {
  const { hub, h, requests } = fixture();
  const ready = Promise.withResolvers<void>(), events: string[] = [];
  h.onDraw = () => {
    if (requests.length === 1) {
      h.panel = true;
      h.focusClear = false;
      setTimeout(() => { h.panel = false; h.focusClear = true; }, 24);
    } else if (requests.length === 3) h.focusClear = false;
  };
  const stop = hub.share(60, 2560, async frame => { events.push((frame.gap ? 'gap-' : 'received-') + requests.length); },
    reason => { events.push(reason); ready.resolve(); });
  try {
    await ready.promise;
    assert.deepEqual(events, ['gap-2', 'paused']);
    assert.equal(requests[1].force, true);
  } finally { stop(); }
});

test('frames keep coming with the bar masked while it verifiably holds the focus', async () => {
  const panel = { x: 110, y: 815, width: 610, height: 98 };
  const { hub, h, requests } = fixture(undefined, () => panel);
  h.panel = true;
  h.focusClear = false;
  h.focused = { focus: { pid: process.pid, role: 'AXTextArea' }, app_pid: process.pid };
  const frames: DesktopFrame[] = [], two = Promise.withResolvers<void>();
  const stop = hub.share(60, 2560, async frame => {
    frames.push(frame);
    if (frames.length === 2) two.resolve();
  }, two.reject);
  try {
    await two.promise;
    assert.deepEqual(frames.map(f => [f.gap, f.target?.windowId]), [[false, 42], [false, 42]]);
    assert.deepEqual(requests[0].masks, [panel, left]);
  } finally { stop(); }
});

test('the bar giving the focus back while the windows are read is read again, not a stop', async () => {
  const { hub, h } = fixture();
  h.panel = true;
  h.focusClear = false;
  h.focused = { focus: { pid: process.pid, role: 'AXTextArea' }, app_pid: process.pid };
  let lists = 0;
  // The user submits: the bar blurs between a snapshot's start and its end.
  h.onList = () => { if (++lists === 3) { h.panel = false; h.focusClear = true; } };
  const frames: DesktopFrame[] = [], reasons: string[] = [], done = Promise.withResolvers<void>();
  const stop = hub.share(60, 2560, async frame => {
    frames.push(frame);
    if (frames.length === 3) done.resolve();
  }, reason => { reasons.push(reason); done.resolve(); });
  try {
    await done.promise;
    assert.deepEqual(reasons, []);
    assert.deepEqual(frames.map(f => f.gap), [false, true, false]);
  } finally { stop(); }
});

test('a brush does not obscure the entire desktop, a moving bubble drops its frame and a private window interrupts', async () => {
  const panel = { x: 110, y: 815, width: 610, height: 98 };
  const { h, hub, requests } = fixture(undefined, () => panel);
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
  const stop = hub.share(60, 2560, async () => {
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

test('only the linked player surface uses the figure mask, a different host window stays fully hidden', async () => {
  const { h, hub, requests } = fixture();
  const figure = { x: 1347, y: 544, width: 231, height: 355 };
  h.windows.unshift({ ...foreground, pid: 271, window_id: 120, bounds: right },
    { ...foreground, pid: 271, window_id: 121, bounds: target });
  h.avatar = { pid: 271, windowId: 120, bounds: figure };
  const next = Promise.withResolvers<void>();
  const stop = hub.share(60, 2560, async () => {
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

test('a player surface the renderer keeps out of every capture is not masked: what is behind her is seen', async () => {
  const { h, hub, requests } = fixture();
  h.windows.unshift({ ...foreground, pid: 271, window_id: 120, bounds: right },
    { ...foreground, pid: 271, window_id: 121, bounds: target });
  h.avatar = { pid: 271, windowId: 120, bounds: { x: 1347, y: 544, width: 231, height: 355 } };
  h.leftOut = [120];
  const first = Promise.withResolvers<void>();
  const stop = hub.share(60, 2560, async () => first.resolve(), first.reject);
  try {
    await first.promise;
    assert.deepEqual(requests[0].masks, [target, left]);
  } finally { stop(); }
});

test('a competing or protected left window cannot be a silent draft source', async () => {
  for (const disposition of ['clear', 'protected', 'ambiguous', 'covered']) {
    const { hub, h } = fixture();
    const source = { ...privateWindow, app_id: 'editor', bounds: { ...left, width: 600 } };
    h.windows = [foreground, disposition === 'protected' ? privateWindow : source];
    if (disposition === 'ambiguous') h.windows.push({ ...source, window_id: 44, bounds: { ...source.bounds, x: -660 } });
    if (disposition === 'covered') h.windows.unshift({ ...privateWindow, window_id: 44 });
    const first = Promise.withResolvers<DesktopFrame>();
    const stop = hub.share(30, 2560, async f => first.resolve(f), first.reject);
    try {
      const frame = await first.promise;
      assert.deepEqual(frame.left, disposition === 'clear' ? { pid: 11, window_id: 43, bounds: source.bounds } : null);
    } finally { stop(); }
  }
});

test('an isolated decoder holds no desktop permission and releasing it cannot drop the motion lease', async () => {
  const { hub, h, tracks, owners } = fixture();
  const source = hub.windowVideo();
  const picture = { avc: 'avc', at: 1, change: 1, width: 100, height: 60 };
  assert.equal((await source.image(picture))?.data, 'decoded');
  assert.deepEqual(tracks, [[]]);
  await hub.startMotion('pose', 'one');
  source.close();
  assert.equal(await source.image(picture), null);
  assert.equal((await hub.motionFrame('pose')).data, 'motion');
  assert.notEqual(owners[0], null);
  assert.equal(owners.at(-1), null, 'motion alone never retains a window decoder');
  hub.stopMotion('pose');
  assert.equal(h.stopped, 1);
});

test('the large view follows the cursor and preserving a mask never changes the native coordinates', async () => {
  const layout = desktopLayout([{ width: 3840, height: 2160 }, left], 2560);
  assert.equal(layout.width, 2560);
  const [large, small] = layout.views;
  assert.deepEqual(large, { x: 0, y: 0, width: 2048, height: 1152 });
  assert.deepEqual(withinView(left, left, small), small);
  assert.deepEqual(withinView({ ...left, width: 320 }, left, small), { ...small, width: 128 });
  const { hub, h, requests } = fixture();
  const second = Promise.withResolvers<void>();
  const events: string[] = [];
  const stop = hub.share(30, 2560, async frame => {
    events.push(String(frame.screens[0].x));
    if (h.cursor === left) second.resolve();
    h.cursor = left;
  }, reason => events.push(reason));
  try {
    await second.promise;
    assert.deepEqual(events, ['0', 'view_changed', '-1280']);
    assert.deepEqual(requests.map(r => [r.tiles[0].id, r.force]), [['two', true], ['one', true]]);
    assert.deepEqual(requests.at(-1)?.masks, [left]);
  } finally { stop(); }
});

test('one display shares only the display under the pointer and follows the pointer through view_changed', async () => {
  const { hub, h, requests, tracks } = fixture();
  const second = Promise.withResolvers<void>();
  const events: unknown[] = [];
  const stop = hub.share(30, 2560, async frame => {
    events.push([frame.screens, frame.bounds]);
    if (h.cursor === left) second.resolve();
    h.cursor = left;
  }, reason => events.push(reason), false, true);
  try {
    await second.promise;
    assert.deepEqual(events, [[[right], right], 'view_changed', [[left], left]]);
    assert.deepEqual(requests.map(r => [r.tiles.map(t => t.id), r.force]), [[['two'], true], [['one'], true]]);
    assert.deepEqual(tracks, [['two'], ['one']]);
  } finally { stop(); }
});

test('motion never samples a closed track during a display rate change', async () => {
  const entering = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { hub, requests } = fixture(async fps => {
    if (fps === 60) {
      entering.resolve();
      await resume.promise;
    }
  });
  await hub.startMotion('solo', 'one');
  const stop = hub.share(60, 2560, async () => {}, assert.fail);
  try {
    await entering.promise;
    const frame = hub.motionFrame('solo');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 0);
    resume.resolve();
    assert.equal((await frame).data, 'motion');
  } finally { resume.resolve(); stop(); hub.stopMotion(); }
});

test('a lock or a protected window moving during a read drops the entire composite', async () => {
  for (const lock of [true, false]) {
    const { hub, h } = fixture();
    const failed = Promise.withResolvers<string>();
    let sent = 0;
    h.onDraw = () => {
      if (lock) h.locked = true;
      else h.windows = [foreground, { ...privateWindow, bounds: right }];
    };
    const stop = hub.share(30, 2560, async () => { sent++; }, failed.resolve);
    try {
      assert.equal(await failed.promise, lock ? 'paused' : 'view_changed');
      assert.equal(sent, 0);
    } finally { stop(); }
  }
});

test('a closing click layer during a window read neither blinds the next frame nor unmasks a private window', async () => {
  const { hub, h, requests } = fixture();
  h.drawing = 100;
  h.windows.unshift({ ...foreground, pid: process.pid, window_id: h.drawing, bounds: right });
  h.onList = () => {
    if (!h.drawing) return;
    h.windows.shift();
    h.drawing = 0;
  };
  const first = Promise.withResolvers<DesktopFrame>();
  const stop = hub.share(30, 2560, async frame => first.resolve(frame), first.reject);
  try {
    await first.promise;
    assert.deepEqual(requests[0].masks, [left]);
  } finally { stop(); }
});

test('a password focus appearing during capture discards the desktop and the control crop without publishing motion', async () => {
  const { h, hub } = fixture();
  await hub.startMotion('pose', 'two');
  const failed = Promise.withResolvers<string>();
  h.onDraw = () => { h.focusClear = false; };
  const stop = hub.share(30, 2560, async () => { failed.reject(new Error('private desktop escaped')); }, failed.resolve);
  try {
    assert.equal(await failed.promise, 'paused');
    assert.equal(await hub.control({ frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 }), null);
    h.focusClear = true;
    // Password focus appearing during motion capture also drops the motion frame.
    await assert.rejects(hub.motionFrame('pose'), { message: 'paused' });
    h.onDraw = () => {};
    h.focusClear = true;
    assert.equal((await hub.motionFrame('pose')).data, 'motion');
  } finally { stop(); hub.stopMotion(); }
});

test('motionFrame enforces paused, blacklist/allow masks on screen sources, and post-capture snapshot stability', async () => {
  const { h, hub, requests } = fixture();
  try {
    await hub.startMotion('screen', 'two');
    const frame = await hub.motionFrame('screen');
    assert.equal(frame.data, 'motion');
    const req = requests.at(-1)!;
    assert.deepEqual(req.tiles, [{ id: 'two', bounds: right }]);
    assert.deepEqual(req.masks, [left]);
    assert.equal(req.allowed, undefined);

    // Allow-list mode passes `allowed` rects so only allowed windows are visible.
    h.rules = parseBlacklist({ mode: 'allow', allow: { bundle_ids: ['editor'] } });
    await hub.motionFrame('screen');
    assert.deepEqual(requests.at(-1)!.allowed, [target]);

    // Paused observation drops frames immediately without reading.
    const beforeCount = requests.length;
    h.paused = true;
    await assert.rejects(hub.motionFrame('screen'), { message: 'paused' });
    assert.equal(requests.length, beforeCount);
    h.paused = false;

    // A private window appearing during capture causes post-capture snapshot check to drop the frame.
    h.rules = parseBlacklist({ mode: 'deny', bundle_ids: ['secret'] });
    h.onDraw = () => { h.windows = [foreground, privateWindow, { ...privateWindow, window_id: 99, bounds: right }]; };
    await assert.rejects(hub.motionFrame('screen'), { message: 'paused' });
  } finally { hub.stopMotion(); }
});

test('a whole screen picked for motion is read from its screen source, not from the shared displays', async () => {
  const { h, hub, requests } = fixture();
  h.displays = [{ id: 'display:1', bounds: right }];
  h.screens = [{ id: 'screen:1:0', bounds: right }];
  try {
    await hub.startMotion('s', 'screen:1:0');
    assert.equal((await hub.motionFrame('s')).data, 'motion');
    assert.deepEqual(requests.at(-1)!.tiles, [{ id: 'screen:1:0', bounds: right }]);
  } finally { hub.stopMotion(); }
});

test('screen motion looks up its screen once, not on every frame', async () => {
  const { h, hub } = fixture();
  try {
    await hub.startMotion('s', 'two');
    for (let i = 0; i < 3; i++) await hub.motionFrame('s');
    assert.equal(h.screenReads, 1);
  } finally { hub.stopMotion(); }
});

test('screen motion goes on when another window takes the focus or a blocked window moves on another display', async () => {
  const { h, hub } = fixture();
  const other = { pid: 13, window_id: 44, app_id: 'notes', app_name: 'Notes', bounds: { x: 1000, y: 100, width: 600, height: 400 } };
  h.windows = [foreground, other, privateWindow];
  try {
    await hub.startMotion('s', 'two');
    h.onDraw = () => {
      h.front = { front: { windowId: 44, pid: 13, bundleId: 'notes' } } as AttentionSample;
      h.windows = [other, foreground, { ...privateWindow, bounds: { ...left, y: 150 } }];
    };
    assert.equal((await hub.motionFrame('s')).data, 'motion');
  } finally { hub.stopMotion(); }
});

test('one display shared: a blocked window moving on the other display does not change the view', async () => {
  const { hub, h, requests } = fixture();
  const events: string[] = [], two = Promise.withResolvers<void>();
  h.onDraw = () => {
    if (requests.length === 1) h.windows = [foreground, { ...privateWindow, bounds: { ...left, y: 150 } }];
  };
  const stop = hub.share(30, 2560, async () => {
    events.push('frame');
    if (events.filter(e => e === 'frame').length === 2) two.resolve();
  }, reason => { events.push(reason); two.resolve(); }, false, true);
  try {
    await two.promise;
    assert.deepEqual(events.filter(e => e !== 'frame'), []);
  } finally { stop(); }
});

test('motionFrame blocks blacklisted, incognito, and unfocused-browser window sources', async () => {
  const browserWin = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: target };
  const { h, hub, requests } = fixture();
  h.windows = [foreground, privateWindow, browserWin];
  try {
    // Allowed non-browser window succeeds.
    await hub.startMotion('ok-win', 'window:42:0');
    assert.equal((await hub.motionFrame('ok-win')).data, 'motion');

    // Blacklisted window is blocked before reading.
    const beforeBlocked = requests.length;
    await hub.startMotion('bad-win', 'window:43:0');
    await assert.rejects(hub.motionFrame('bad-win'), { message: 'paused' });
    assert.equal(requests.length, beforeBlocked);

    // Unfocused browser window has unknown incognito state and is blocked.
    await hub.startMotion('bg-browser', 'window:55:0');
    await assert.rejects(hub.motionFrame('bg-browser'), { message: 'paused' });
    assert.equal(requests.length, beforeBlocked);

    // Focused incognito browser window is blocked when incognito rule is enabled.
    h.rules = parseBlacklist({ mode: 'deny', incognito: true });
    h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome' } } as AttentionSample;
    h.browserTab = { ok: true, result: { url_host: null, incognito: true } };
    await assert.rejects(hub.motionFrame('bg-browser'), { message: 'paused' });

    // Focused non-incognito browser window is allowed, unless tab changes mid-capture.
    h.browserTab = { ok: true, result: { url_host: 'example.com', incognito: false } };
    assert.equal((await hub.motionFrame('bg-browser')).data, 'motion');
    h.onDraw = () => { h.browserTab = { ok: true, result: { url_host: 'bank.example', incognito: true } }; };
    await assert.rejects(hub.motionFrame('bg-browser'), { message: 'paused' });
  } finally { hub.stopMotion(); }
});

test('filterMotionSources omits blacklisted, own, incognito, and unfocused-browser windows and clears screen thumbnails when private windows exist', async () => {
  const browserWin = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: target };
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: target };
  const { h, hub } = fixture();
  h.windows = [foreground, privateWindow, browserWin, ownWin];
  const raw = [
    { id: 'screen:1:0', name: 'Display 1', kind: 'screen' as const, thumbnailDataUrl: 'data:image/png;base64,SCREEN' },
    { id: 'window:42:0', name: 'Editor', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,ED' },
    { id: 'window:43:0', name: 'Secret', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,SEC' },
    { id: 'window:55:0', name: 'Chrome', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,CHR' },
    { id: 'window:77:0', name: 'Own', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,OWN' },
  ];
  const filtered = await hub.filterMotionSources(raw);
  assert.deepEqual(filtered.map(s => [s.id, s.thumbnailDataUrl]), [
    ['screen:1:0', ''],
    ['window:42:0', 'data:image/png;base64,ED'],
  ]);

  // With no blocked windows in deny mode, screen thumbnail is preserved.
  h.windows = [foreground];
  const clear = await hub.filterMotionSources(raw.slice(0, 2));
  assert.deepEqual(clear.map(s => [s.id, s.thumbnailDataUrl]), [
    ['screen:1:0', 'data:image/png;base64,SCREEN'],
    ['window:42:0', 'data:image/png;base64,ED'],
  ]);

  // When paused, no sources or thumbnails are returned.
  h.paused = true;
  assert.deepEqual(await hub.filterMotionSources(raw), []);
});

test('a refused window behind an allowed one is masked only where it shows, left out once the capture leaves it out', async () => {
  const { h, hub, requests } = fixture();
  const behind = { pid: 12, window_id: 44, app_id: 'other', app_name: 'Other', bounds: { x: -2, y: 38, width: 1924, height: 1042 } };
  h.rules = parseBlacklist({ mode: 'allow', allow: { bundle_ids: ['editor'] } });
  h.windows = [foreground, behind];
  const masked = (masks: typeof target[], x: number, y: number) =>
    masks.some(m => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
  let frames = 0;
  const done = Promise.withResolvers<void>();
  const stop = hub.share(60, 2560, async () => {
    frames++;
    if (frames === 1) h.windows = [behind, foreground];
    else if (frames === 2) h.leftOut = [44];
    else done.resolve();
  }, done.reject);
  try {
    await done.promise;
    const under = requests[0].masks;
    assert.deepEqual(requests[0].allowed, [target]);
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
