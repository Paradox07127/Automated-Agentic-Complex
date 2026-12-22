import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parseBlacklist, type AttentionSample } from '../src/common/attention.ts';
import { type MediaMessage, type MotionRequest, type Part, type Picture, type RenderRequest, project } from '../src/common/capture.ts';
import { barFocusSafe, focusClear, FrameHub, type DesktopFrame } from '../src/main/stream/frames.ts';
import { type FakeAnswer, SECURE_READINGS, secureAnswers } from './fake-helper.ts';

const left = { x: -1280, y: 100, width: 1280, height: 800 };
const right = { x: 0, y: 0, width: 1920, height: 1080 };
const target = { x: 10, y: 20, width: 960, height: 540 };
const foreground = { pid: 10, window_id: 42, app_id: 'editor', app_name: 'Editor', bounds: target, alpha: 1 as number | undefined };
const WHOLE: Part = [0, 0, 1, 1];
const MOTION = new Uint8Array([1]);
const privateWindow = { pid: 11, window_id: 43, app_id: 'secret', app_name: 'Secret', bounds: left };

function fixture(open?: (fps: number) => Promise<void>, panelBounds?: () => typeof target | null) {
  const requests: RenderRequest[] = [], motions: MotionRequest[] = [], tracks: string[][] = [], owners: (number | null)[] = [], followed: (string | null)[] = [];
  const h = { cursor: right, panel: false, locked: false, paused: false, frame: 1, focusClear: true, stopped: 0, windows: [foreground, privateWindow], drawing: 0,
    avatar: null as DesktopFrame['target'], leftOut: [] as number[], asked: [] as number[][], onDraw: () => {}, onList: () => {}, onMotion: () => {}, focused: null as Record<string, unknown> | null,
    rules: parseBlacklist({ mode: 'deny', bundle_ids: ['secret'] }), screenReads: 0, secure: (): boolean | null => false,
    displays: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }], ops: [] as string[], avatarExcluded: false,
    screens: [{ id: 'one', bounds: left }, { id: 'two', bounds: right }],
    front: { front: { windowId: 42, pid: 10, bundleId: 'editor' } } as AttentionSample,
    browserTab: { ok: true, result: { url_host: 'example.com', incognito: false } } as { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } } };
  const hub = new FrameHub({
    reader: {
      async sources(ids, fps, owner, motion) { tracks.push(ids); owners.push(owner); followed.push(motion); await open?.(fps); },
      async read(req) {
        if ('avc' in req) return { ...req, data: 'decoded' };
        requests.push(req);
        h.onDraw();
        return { data: req.purpose, width: 2560, height: 864, at: Date.now(), change: 1 };
      },
      async motion(req) { motions.push(req); h.onMotion(); return { jpeg: MOTION, at: Date.now(), time: h.frame }; },
      dispose: () => h.stopped++,
    },
    cursorScreen: () => h.cursor,
    displays: async () => h.displays,
    screens: async () => { h.screenReads++; return h.screens; },
    helper: { request: async (op: string): Promise<FakeAnswer> => {
      h.ops.push(op);
      if (op === 'windows.list') {
        const windows = [...h.windows];
        h.onList();
        return { ok: true, result: { windows } };
      }
      if (op === 'browser.front_tab') return h.browserTab;
      if (op === 'ax.focused' && h.focused) return { ok: true, result: h.focused };
      return { ok: true, result: { focus_clear: h.focusClear, secure_input: op === 'attention.sample' ? h.secure() : false, locked: h.locked } };
    } },
    ownPids: () => [process.pid, 271], drawing: () => h.drawing, avatar: () => h.avatar, uncaptured: ids => { h.asked.push(ids); return ids.filter(id => h.leftOut.includes(id)); }, avatarExcluded: () => h.avatarExcluded, panelBounds: panelBounds ?? (() => null),
    panelFocused: () => h.panel, paused: () => h.paused,
    blacklist: () => h.rules,
    front: () => h.front,
  });
  return { hub, h, tracks, requests, motions, owners, followed };
}

test('two displays, a track of its own for pose and a native-scale window crop for control', async () => {
  const { hub, h, tracks, requests, motions, followed } = fixture();
  const first = Promise.withResolvers<DesktopFrame>();
  const stop = hub.share(60, 2560, async f => first.resolve(f), first.reject);
  try {
    const d = await first.promise;
    assert.deepEqual(d.bounds, { x: -1280, y: 0, width: 3200, height: 1080 });
    assert.deepEqual(project(left, d.bounds, d.picture.width, d.picture.height), { x: 0, y: 80, width: 1024, height: 640 });
    assert.deepEqual(requests[0].masks, [left]);
    await hub.startMotion('follow', 'two');
    assert.deepEqual([tracks.at(-1), followed.at(-1)], [['one', 'two'], 'two']);
    await hub.motionFrame('follow', [.25, 0, .5, 1]);
    assert.deepEqual(motions, [{ motion: [.25, 0, .5, 1], side: 640, masks: [], bounds: right }]);
    const active = { frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 };
    assert.equal(await hub.control(active), 'control');
    assert.deepEqual(requests.at(-1)?.crop, target);
    h.windows.unshift({ ...privateWindow, bounds: target });
    assert.equal(await hub.control(active), null, 'a covered window cannot reuse the desktop');
    stop();
    assert.equal(h.stopped, 0, 'stopping collaboration leaves the selected motion source');
    assert.equal((await hub.motionFrame('follow', WHOLE)).jpeg, MOTION);
    hub.stopMotion('follow');
    assert.equal(h.stopped, 1);
    await assert.rejects(hub.motionFrame('follow', WHOLE));
  } finally { stop(); hub.stopMotion(); }
});

test('secure input the helper does not know is asked once more; only a known false lets a desktop or window frame out', async () => {
  const entries: [string, (h: ReturnType<typeof fixture>) => Promise<boolean>][] = [
    ['desktop frame', async ({ hub }) => {
      const first = Promise.withResolvers<boolean>();
      const stop = hub.share(60, 2560, async () => first.resolve(true), () => first.resolve(false));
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
  assert.equal((await hub.motionFrame('pose', WHOLE)).jpeg, MOTION);
  assert.notEqual(owners[0], null);
  assert.equal(owners.at(-1), null, 'motion alone never retains a window decoder');
  hub.stopMotion('pose');
  assert.equal(h.stopped, 1);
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

test('a picture counts from the capture of the frame before it, and a still window from its last reading', async () => {
  const { hub, h } = fixture();
  await hub.startMotion('solo', 'one');
  try {
    const dt = async (frame: number) => { h.frame = frame; return (await hub.motionFrame('solo', WHOLE)).dt; };
    assert.equal(await dt(1000), 1 / 30);
    assert.equal(await dt(1040), .04);
    const again = await dt(1040);
    assert.ok(again >= 0 && again < 1 / 60, 'the same frame again, read at once');
    // Slower than agentd's retargeting takes: the page still gets the real interval.
    assert.ok(Math.abs(await dt(3000) - (1.96 - again)) < 1e-9);
  } finally { hub.stopMotion(); }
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

test('a password focus appearing during capture discards the desktop and the control crop and leaves motion alone', async () => {
  const { h, hub } = fixture();
  await hub.startMotion('pose', 'two');
  const failed = Promise.withResolvers<string>();
  h.onDraw = () => { h.focusClear = false; };
  const stop = hub.share(30, 2560, async () => { failed.reject(new Error('private desktop escaped')); }, failed.resolve);
  try {
    assert.equal(await failed.promise, 'paused');
    assert.equal(await hub.control({ frame: target, pid: 10, windowId: 42, bundleId: 'editor', launchedAt: 1 }), null);
    assert.equal((await hub.motionFrame('pose', WHOLE)).jpeg, MOTION);
  } finally { stop(); hub.stopMotion(); }
});

test('whole-screen motion hides only her own windows, and neither a private window nor the allow list changes it', async () => {
  const { hub, h, motions } = fixture();
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: { x: 1000, y: 600, width: 400, height: 300 } };
  h.windows = [{ ...privateWindow, bounds: target }, foreground];
  try {
    await hub.startMotion('screen', 'two');
    for (const rules of [{ mode: 'deny', bundle_ids: ['secret'] }, { mode: 'allow', allow: { bundle_ids: ['editor'] } }]) {
      h.rules = parseBlacklist(rules);
      await hub.motionFrame('screen', WHOLE);
      assert.deepEqual([motions.at(-1)!.bounds, motions.at(-1)!.masks], [right, []]);
    }
    const figure = { pid: 271, windowId: 90, bounds: { x: 1600, y: 640, width: 64, height: 320 } };
    h.avatar = figure;
    h.windows = [{ pid: 271, window_id: 90, app_id: 'player', app_name: 'Player', bounds: right }, ownWin, foreground];
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.at(-1)!.masks, [figure.bounds, ownWin.bounds]);
    h.avatarExcluded = true;
    await hub.motionFrame('screen', WHOLE);
    assert.deepEqual(motions.at(-1)!.masks, [ownWin.bounds], 'no box over the dancer where the system leaves her out already');
    assert.deepEqual(h.asked, [], 'motion never moves what the shared desktop leaves out');

    const beforeCount = motions.length, lists = () => h.ops.filter((op) => op === 'windows.list').length, listed = lists();
    h.paused = true;
    await assert.rejects(hub.motionFrame('screen', WHOLE), { message: 'paused' });
    assert.equal(motions.length, beforeCount);
    assert.equal(lists(), listed, 'paused: no window list, so no title, is read');
  } finally { hub.stopMotion(); }
});

test('the browser in front shows on the desktop only by a tab answer that names its window: another window, null or none hides it', async () => {
  const chrome = { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: target, alpha: 1 };
  for (const [named, shown] of [[55, true], [56, false], [null, false], [undefined, false]] as const) {
    const { hub, h, requests } = fixture();
    h.windows = [chrome, privateWindow];
    h.rules = parseBlacklist({ mode: 'deny', incognito: true, bundle_ids: ['secret'] });
    h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome' } } as AttentionSample;
    h.browserTab = { ok: true, result: { url_host: 'example.com', incognito: false, ...named === undefined ? {} : { window_id: named } } };
    const first = Promise.withResolvers<DesktopFrame>();
    const stop = hub.share(60, 2560, async f => first.resolve(f), first.reject);
    try {
      const d = await first.promise;
      assert.deepEqual(requests[0].masks, shown ? [left] : [target, left], `window_id ${named}`);
      assert.deepEqual(d.target, shown ? { pid: 12, windowId: 55, bounds: target } : null, `window_id ${named}`);
    } finally { stop(); }
  }
});

test('motion follows any picked window, in front or behind, with no window, browser or focus check', async () => {
  const { h, hub, motions, followed } = fixture();
  h.windows = [foreground, privateWindow, { pid: 12, window_id: 55, app_id: 'com.google.Chrome', app_name: 'Google Chrome', bounds: target }];
  h.rules = parseBlacklist({ mode: 'deny', incognito: true, bundle_ids: ['secret'] });
  h.browserTab = { ok: true, result: { url_host: null, incognito: true } };
  h.focusClear = false;
  h.front = { front: { windowId: 55, pid: 12, bundleId: 'com.google.Chrome' }, secureInput: true } as AttentionSample;
  try {
    for (const id of ['window:43:0', 'window:55:0']) {
      await hub.startMotion('follow', id);
      assert.equal((await hub.motionFrame('follow', WHOLE)).jpeg, MOTION);
      assert.deepEqual([followed.at(-1), motions.at(-1)!.bounds, motions.at(-1)!.masks], [id, null, []]);
    }
    assert.deepEqual(h.ops, []);
    h.front = { ...h.front, locked: true };
    await assert.rejects(hub.motionFrame('follow', WHOLE), { message: 'stream_ended' });
  } finally { hub.stopMotion(); }
});

test('the motion sources offered leave out only her own windows, and none is offered while paused', async () => {
  const ownWin = { pid: process.pid, window_id: 77, app_id: 'local.agenticcomplex.companion', app_name: 'Agentic Complex', bounds: target };
  const { h, hub } = fixture();
  h.windows = [foreground, privateWindow, ownWin];
  const raw = [
    { id: 'screen:1:0', name: 'Display 1', kind: 'screen' as const, thumbnailDataUrl: 'data:image/png;base64,SCREEN' },
    { id: 'window:42:0', name: 'Editor', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,ED' },
    { id: 'window:43:0', name: 'Secret', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,SEC' },
    { id: 'window:77:0', name: 'Own', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,OWN' },
  ];
  assert.deepEqual(await hub.filterMotionSources(raw), raw.slice(0, 3));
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

test('a window in front that the helper does not give as opaque leaves the refused window behind it masked whole', async () => {
  for (const alpha of [.85, undefined]) {
    const { h, hub, requests } = fixture();
    const behind = { pid: 12, window_id: 44, app_id: 'other', app_name: 'Other', bounds: { x: -2, y: 38, width: 1924, height: 1042 } };
    h.rules = parseBlacklist({ mode: 'allow', allow: { bundle_ids: ['editor'] } });
    h.windows = [Object.assign({}, foreground, { alpha }), behind];
    const first = Promise.withResolvers<void>();
    const stop = hub.share(60, 2560, async () => first.resolve(), first.reject);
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
    h.onMotion = () => { h.windows = [{ ...ownWin, bounds: { ...moved, x: h.frame++ } }, foreground]; };
    await assert.rejects(hub.motionPreview('screen'), { message: 'capture_failed' }, 'the page\'s preview waits for no next frame');
  } finally { hub.stopMotion(); }
});

test('a shared desktop while observation is paused ends paused without reading the window list and its titles; unpaused it reads it', async () => {
  for (const paused of [true, false]) {
    const { hub, h } = fixture();
    h.paused = paused;
    const ended = Promise.withResolvers<string>();
    const stop = hub.share(60, 2560, async () => ended.resolve('frame'), (reason) => ended.resolve(reason));
    try {
      assert.equal(await ended.promise, paused ? 'paused' : 'frame');
      assert.equal(h.ops.includes('windows.list'), !paused);
    } finally { stop(); }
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
    assert.deepEqual(await hub.filterMotionSources(raw), change === 'none' ? raw : [], change);
  }
});

test('a follow that starts while another track opens reads only once its own is open', async () => {
  const opened: (() => void)[] = [];
  const { hub, followed, motions } = fixture(() => new Promise(resolve => opened.push(resolve)));
  const decoder = hub.windowVideo();
  await new Promise(resolve => setImmediate(resolve));
  const started = hub.startMotion('pose', 'window:7');
  decoder.close();
  opened.shift()!();
  await started;
  const picture = hub.motionFrame('pose', WHOLE);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([followed.at(-1), motions.length], ['window:7', 0]);
  opened.shift()!();
  assert.equal((await picture).jpeg, MOTION);
});

/** A track of the media page's fake `getUserMedia`. */
class FakeTrack {
  stopped = false; muted = false;
  stop() { this.stopped = true; }
}
/** How the media page's next `getUserMedia` of a source answers; each track it gave, by source. */
const media = { open: async (_id: string) => {}, tracks: [] as [string, FakeTrack][], processorFails: false };

/** The media page (src/preload/capture.ts) over a fake ipcRenderer, Chromium's media and canvases; `ask` sends it one request. */
const mediaPage = (() => {
  let page: Promise<(request: MediaMessage) => Promise<unknown[]>> | undefined;
  return () => page ??= (async () => {
  const handlers: ((event: unknown, n: number, request: MediaMessage) => void)[] = [];
  const replies = new Map<number, (reply: unknown[]) => void>();
  (globalThis as Record<string, unknown>).__fakeElectron = { ipcRenderer: {
    on: (_: string, fn: (event: unknown, n: number, request: MediaMessage) => void) => handlers.push(fn),
    send: (_: string, n: number, ...reply: unknown[]) => replies.get(n)!(reply) } };
  registerHooks({ resolve: (specifier, context, next) => specifier === 'electron'
    ? { url: `data:text/javascript,${encodeURIComponent('export const ipcRenderer = globalThis.__fakeElectron.ipcRenderer;')}`, shortCircuit: true }
    : next(specifier, context) });
  const getUserMedia = async (c: { video: { mandatory: { chromeMediaSourceId: string } } }) => {
    const id = c.video.mandatory.chromeMediaSourceId, track = new FakeTrack();
    await media.open(id);
    media.tracks.push([id, track]);
    return { getTracks: () => [track], getVideoTracks: () => [track], get active() { return !track.stopped; } };
  };
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia } }, configurable: true });
  class Processor {
    readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) };
    constructor() { if (media.processorFails) throw new Error('no processor'); }
  }
  const document = { createElement: () => ({ muted: false, playsInline: false, srcObject: null, videoWidth: 100, videoHeight: 100, readyState: 4,
    play: async () => {} }) };
  // Each encoded picture is the list of rectangles its last paint filled: the background, then the masks.
  class Canvas {
    width: number; height: number; fills: number[][] = [];
    constructor(width: number, height: number) { this.width = width; this.height = height; }
    getContext() {
      return { fillRect: (...r: number[]) => this.fills.push(r), beginPath() {}, rect() {}, clip() {}, save() {}, restore() {}, drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }) };
    }
    async convertToBlob() {
      const fills = this.fills;
      this.fills = [];
      return new Blob([JSON.stringify(fills)]);
    }
  }
  class Reader {
    result: string | null = null; onload?: () => void; onerror?: () => void;
    readAsDataURL(blob: Blob) { void blob.text().then(text => { this.result = 'data:;base64,' + btoa(text); this.onload?.(); }); }
  }
  class Decoder {
    state = 'configured'; output: (frame: unknown) => void;
    constructor(init: { output: (frame: unknown) => void }) { this.output = init.output; }
    configure() {}
    decode() { this.output({ displayWidth: 100, displayHeight: 100, close() {} }); }
    flush() { return Promise.resolve(); }
    close() { this.state = 'closed'; }
  }
  Object.assign(globalThis, { window: { addEventListener() {} }, document, OffscreenCanvas: Canvas, FileReader: Reader, VideoDecoder: Decoder,
    EncodedVideoChunk: class {}, MediaStreamTrackProcessor: Processor });
  const { installCapture } = await import('../src/preload/capture.ts');
  installCapture();
  let n = 0;
  return (request: MediaMessage) => new Promise<unknown[]>(resolve => { replies.set(++n, resolve); handlers[0]({}, n, request); });
  })();
})();
const fills = (picture: unknown) => (JSON.parse(atob((picture as Picture).data)) as number[][]).slice(1);

test('a control crop of an older pushed picture keeps the masks the desktop drew it under', async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:1', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  await ask({ ids: [tile.id], fps: 1, sharing: 1, motion: null });
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now() - 1000, change: 1 } });
  const blocked = { x: 10, y: 10, width: 20, height: 20 }, moved = { x: 60, y: 10, width: 20, height: 20 };
  for (const masks of [[blocked], [moved]]) {
    await ask({ tiles: [tile], crop: null, masks, side: 100, purpose: 'desktop', generation: 0, force: true });
  }
  const [control, error] = await ask({ tiles: [tile], crop: tile.bounds, masks: [], side: 2560, purpose: 'control', generation: 0 });
  assert.equal(error, undefined);
  assert.deepEqual(fills(control), [[8, 8, 25, 25], [58, 8, 25, 25]], 'the picture predates both masks, so both cover it');
});

test("a control read between two desktop pictures leaves the desktop's own masks on the next pushed picture", async () => {
  const ask = await mediaPage();
  const tile = { id: 'display:2', bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const desktop = (masks: typeof tile.bounds[]) => ask({ tiles: [tile], crop: null, masks, side: 100, purpose: 'desktop', generation: 1, force: true });
  await ask({ ids: [tile.id], fps: 1, sharing: 2, motion: null });
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now() - 1000, change: 1 } });
  const shown = { x: 20, y: 50, width: 10, height: 10 }, moved = { x: 70, y: 50, width: 10, height: 10 };
  await desktop([shown]);
  await ask({ tiles: [tile], crop: tile.bounds, masks: [], side: 2560, purpose: 'control', generation: 1 });
  // A picture taken after that read and before the window moved shows it where it was.
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), change: 1 } });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(fills((await desktop([moved]))[0]), [[18, 48, 15, 15], [68, 48, 15, 15]], 'both places stay covered');
  await ask({ push: tile.id, frame: { avc: '', width: 100, height: 100, at: Date.now(), change: 1 } });
  assert.deepEqual(fills((await desktop([moved]))[0]), [[68, 48, 15, 15]], 'a picture taken after the move keeps only its mask');
});

test('a follow whose track opens after a later request is stopped and leaves the later follow, and a track whose follow fails is stopped', async () => {
  const ask = await mediaPage();
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
  media.tracks = [];
  const slow = Promise.withResolvers<void>();
  media.open = id => id === 'window:1' ? slow.promise : Promise.resolve();
  const first = ask({ ids: [], fps: 1, sharing: null, motion: 'window:1' });
  assert.deepEqual(await ask({ ids: [], fps: 1, sharing: null, motion: 'window:2' }), [undefined]);
  slow.resolve();
  assert.equal((await first)[1], 'capture_failed', 'the request the shell gave up on');
  const track = (id: string) => media.tracks.find(([source]) => source === id)![1];
  assert.deepEqual([track('window:1').stopped, track('window:2').stopped], [true, false]);
  await ask({ ids: [], fps: 1, sharing: null, motion: 'window:2' });
  assert.equal(media.tracks.length, 2, 'the later follow is the one kept');

  media.processorFails = true;
  assert.equal((await ask({ ids: [], fps: 1, sharing: null, motion: 'window:3' }))[1], 'capture_failed');
  media.processorFails = false;
  assert.equal(track('window:3').stopped, true);
  assert.equal(track('window:2').stopped, true, 'following another window stops the one before');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});

test('a display track that opens after a later request is stopped and never drawn from', async () => {
  const ask = await mediaPage();
  media.tracks = [];
  const slow = Promise.withResolvers<void>();
  media.open = () => slow.promise;
  const first = ask({ ids: ['screen:1'], fps: 1, sharing: 3, motion: null });
  assert.deepEqual(await ask({ ids: [], fps: 1, sharing: 3, motion: null }), [undefined]);
  slow.resolve();
  assert.equal((await first)[1], 'capture_failed');
  assert.equal(media.tracks[0][1].stopped, true);
  media.open = async () => {};
  assert.deepEqual(await ask({ ids: ['screen:1'], fps: 1, sharing: 3, motion: null }), [undefined]);
  assert.equal(media.tracks[1][1].stopped, false, 'a request still waited for keeps its track');
  await ask({ ids: [], fps: 1, sharing: null, motion: null });
});
