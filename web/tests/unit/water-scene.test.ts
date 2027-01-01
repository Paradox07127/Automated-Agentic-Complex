import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Drone } from '../../src/surfaces/desktop/water/drone';
import { Effects } from '../../src/surfaces/desktop/water/effects';
import type { Aim } from '../../src/surfaces/desktop/water/hover';
import { WaterScene } from '../../src/surfaces/desktop/water/scene';

// The jet's flight and where it is drawn, with the drawing itself left out.

const PAGE = { x: 1600, y: 950 }, FRAME = 1000 / 60;
/** What the last frame drew: the jet's strips and the places the splash came from. */
let strips: Aim[][], splashes: Aim[];
/** The impacts of each frame, as the shell is told. */
let told: (Aim | null)[];
let frame: FrameRequestCallback, at: number, canvas: HTMLCanvasElement, scene: WaterScene;
const lost = vi.fn();

beforeEach(async () => {
  lost.mockClear();
  const gl = new Proxy({ canvas: undefined as unknown, getExtension: () => ({ loseContext() {} }) }, { get: (own, key) => Reflect.get(own, key) ?? (() => ({})) });
  canvas = gl.canvas = document.createElement('canvas');
  Object.defineProperties(canvas, { clientWidth: { value: PAGE.x }, clientHeight: { value: PAGE.y } });
  canvas.getContext = (() => gl) as never;
  vi.stubGlobal('innerWidth', PAGE.x);
  vi.stubGlobal('innerHeight', PAGE.y);
  vi.stubGlobal('requestAnimationFrame', (next: FrameRequestCallback) => ((frame = next), 1));
  vi.spyOn(Drone, 'load').mockResolvedValue({ seconds: () => 1, draw: () => ({ middle: [0, 0, 0], muzzle: [0, 0, 0] }) } as never);
  vi.spyOn(Effects, 'load').mockResolvedValue({
    begin() {}, end() {}, hold() {}, step() {}, drawBits() {}, flying: false,
    line: (layer: string, way: Aim[]) => void (layer === 'bright' && strips.push(way)),
    emit: (layer: string, from: { at: Aim }) => void (layer === 'veil' && splashes.push(from.at)),
  } as never);
  told = [];
  at = performance.now();
  scene = await WaterScene.open(canvas, { x: 600, y: 500 }, 700, (to) => void told.push(to), lost);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** She stands left of x = 700; the shell's word comes before the next frame. */
const answer = () => {
  const to = told.at(-1)!;
  scene.answered(to, to !== null && to.x < 700);
};
/** The longest step within one strip. */
const widest = () => Math.max(0, ...strips.flatMap((way) => way.slice(1).map((p, i) => Math.hypot(p.x - way[i]!.x, p.y - way[i]!.y))));
const run = (frames: number, each = () => {}) => {
  for (let i = 0; i < frames; i++) {
    strips = [];
    splashes = [];
    frame((at += FRAME));
    each();
  }
};

it('splashes only where the shell said that the water meets her, and ends only the water that did', () => {
  scene.pressing = true;
  run(60, answer);
  expect(splashes).toEqual([{ x: 600, y: 500 }]);
  scene.aim = { x: 1000, y: 500 };
  const all: Aim[] = [];
  run(60, () => {
    all.push(...splashes);
    answer();
  });
  expect(all.every((p) => p.x < 700)).toBe(true);
  expect(splashes).toEqual([]);
  // The water that misses her flies on past the pointer, also once the jet is back on her.
  const beyond = () => Math.max(...strips.flat().map((p) => p.y));
  expect(beyond()).toBeGreaterThan(600);
  scene.aim = { x: 600, y: 500 };
  while ((told.at(-1)?.x ?? PAGE.x) > 700) run(1, answer);
  run(1, answer);
  expect(beyond()).toBeGreaterThan(600);
});

it('draws the water of two presses as strips of their own', () => {
  scene.aim = { x: 800, y: 100 };
  run(60);
  scene.pressing = true;
  run(20);
  scene.pressing = false;
  // Let go and pressed again within a frame.
  scene.pressing = true;
  scene.pressing = false;
  run(4);
  scene.aim = { x: 800, y: 900 };
  run(8);
  scene.pressing = true;
  let most = 0;
  run(60, () => (most = Math.max(most, widest())));
  expect(most).toBeLessThan(60);
});

it('draws no water between the jet that meets her and what missed her before', () => {
  scene.aim = { x: 1000, y: 500 };
  scene.pressing = true;
  run(60, answer);
  let most = 0, apart = false;
  for (let x = 1000; x > 500; x -= 10) {
    scene.aim = { x, y: 500 };
    run(1, () => {
      answer();
      most = Math.max(most, widest());
      apart ||= strips.length === 2;
    });
  }
  expect([apart, most < 60]).toEqual([true, true]);
});

it('says that its graphics were lost, but not when it ends them itself', () => {
  canvas.dispatchEvent(new Event('webglcontextlost'));
  expect(lost).toHaveBeenCalledTimes(1);
  scene.stop();
  canvas.dispatchEvent(new Event('webglcontextlost'));
  expect(lost).toHaveBeenCalledTimes(1);
});

it('says so when a frame cannot be drawn, so that the drone is put away', () => {
  strips = null as never;
  scene.pressing = true;
  expect(() => { for (let i = 0; i < 60; i++) frame((at += FRAME)); }).not.toThrow();
  expect(lost).toHaveBeenCalled();
});

it('draws the water of a click two frames long', () => {
  scene.pressing = true;
  run(2);
  scene.pressing = false;
  let drawn = 0;
  run(20, () => (drawn += strips.length));
  expect(drawn).toBeGreaterThan(0);
});
