import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appKitY, helperY } from '../src/common/attention.ts';
import { aboveRects, DesktopSurfaces, firstInteractive, readScreens, readWindows, type SurfaceInput } from '../src/common/surfaces.ts';

/** C12 `screens.list`: one 1440×900 display with a 25 pt menu bar (examples/ok-windows.ndjson). */
const SCREENS = { screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] };

type W = { id: number; pid?: number; x: number; y: number; w: number; h: number; layer?: number; alpha?: number };
/** C12 `windows.list` result, front to back, CG bounds. */
const windowsResult = (list: W[]) => ({
  windows: list.map((w) => ({ window_id: w.id, pid: w.pid ?? 700, bounds: { x: w.x, y: w.y, width: w.w, height: w.h },
    ...(w.layer === undefined ? {} : { layer: w.layer }), ...(w.alpha === undefined ? {} : { alpha: w.alpha }) })),
});

function input(list: W[]): SurfaceInput {
  const { screens, mainHeight } = readScreens(SCREENS, appKitY);
  return { windows: readWindows(windowsResult(list)), excludedPids: new Set([4100]), screens, mainHeight, frontPid: null,
    helperY: appKitY };
}

test('Only layer 0, visible, ≥ 80 pt, on-screen windows of other processes are listed, front to back, in global points', () => {
  const d = new DesktopSurfaces();
  d.update(input([
    { id: 1, x: 10, y: 10, w: 300, h: 300, layer: 25 },
    { id: 2, x: 10, y: 10, w: 300, h: 300, alpha: 0 },
    { id: 3, x: 10, y: 10, w: 79, h: 300 },
    { id: 4, pid: 4100, x: 10, y: 10, w: 300, h: 300 },
    { id: 5, x: 3000, y: 10, w: 300, h: 300 },
    { id: 6, x: 100, y: 100, w: 300, h: 200 },
    { id: 7, x: 0, y: 250, w: 1000, h: 400 },
  ]));
  assert.deepEqual(d.all.map((w) => [w.window_id, w.order, w.display_id, w.generation]), [[6, 0, 1, 1], [7, 1, 1, 1]]);
  assert.deepEqual(d.all[0]!.frame, { x: 100, y: 600, w: 300, h: 200 });
  assert.deepEqual(d.presence(1), { kind: 'notListed' });
  assert.deepEqual(d.presence(99), { kind: 'closed' });
});

test('Windows: each display has its taskbar, small or large; her display\'s is the seat, another display\'s the next generation', () => {
  // A 1920×1080 primary with a 30 px taskbar, a 2560×1440 display on its right with a 72 px one, pixels y down.
  const result = { screens: [
    { display_id: 11, frame: { x: 0, y: 0, width: 1920, height: 1080 }, visible: { x: 0, y: 0, width: 1920, height: 1050 },
      dock: { x: 0, y: 1050, width: 1920, height: 30 }, scale: 1, primary: true },
    { display_id: 12, frame: { x: 1920, y: 0, width: 2560, height: 1440 }, visible: { x: 1920, y: 0, width: 2560, height: 1368 },
      dock: { x: 1920, y: 1368, width: 2560, height: 72 }, scale: 1.5, primary: false }] };
  const { screens, mainHeight } = readScreens(result, helperY);
  const d = new DesktopSurfaces();
  const at = (body: { x: number; y: number; w: number; h: number }) => {
    d.update({ ...input([]), screens, mainHeight, helperY }, body);
    return d.all.map((w) => [w.display_id, w.generation, w.frame, w.edges]);
  };
  assert.deepEqual(at({ x: 600, y: 700, w: 100, h: 300 }), [[11, 1, { x: 0, y: 1050, w: 1920, h: 30 }, [{ side: 'top', segments: [[0, 1920]] }]]]);
  assert.deepEqual(at({ x: 3000, y: 1000, w: 150, h: 360 }), [[12, 2, { x: 1920, y: 1368, w: 2560, h: 72 }, [{ side: 'top', segments: [[1920, 4480]] }]]]);
  assert.deepEqual(at({ x: 3010, y: 1000, w: 150, h: 360 }).map((w) => w[1]), [2]);
  assert.deepEqual(at({ x: 600, y: 700, w: 100, h: 300 }).map((w) => w[1]), [3]);
});

test('Each of twelve windows over the one she sits on covers its own place, none the gaps between them', () => {
  const over = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, x: i * 100, y: 300, w: 80, h: 100 }));
  const rects = aboveRects(input([...over, { id: 50, x: 0, y: 300, w: 1300, h: 400 }]), 50, { x: 0, y: 400, w: 1300, h: 300 });
  assert.deepEqual(rects, over.map((w) => ({ x: w.x, y: 500, w: 80, h: 100 })));
});

test('The first interactive control up the chain, stopping at a window, an application or a web area', () => {
  const frame = { x: 0, y: 0, w: 50, h: 20 };
  assert.equal(firstInteractive([{ role: 'AXStaticText', subrole: null, frame }, { role: 'AXButton', subrole: null, frame }])?.role, 'AXButton');
  assert.equal(firstInteractive([{ role: 'AXStaticText', subrole: null, frame }, { role: 'AXWebArea', subrole: null, frame },
    { role: 'AXButton', subrole: null, frame }]), null);
  assert.equal(firstInteractive([{ role: 'AXButton', subrole: null, frame: { x: 0, y: 0, w: 0, h: 20 } }]), null);
});
