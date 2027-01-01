// 射流无人机 drawn over the desktop, in page points: the drone that keeps beside the pointer, its jet, and the spray where the jet ends. One
// canvas, one frame loop, both only while the page is open.
import { clamp } from '../../../../../protocol/ui-bridge/values.mts';
import { glProgram } from '../gl';
import { type Clip, Drone, type Pose, REACH, type Vec3 } from './drone';
import { Effects } from './effects';
import { type Aim, hoverPlace, hoverSide, type Side } from './hover';

/** A bit of the jet. `due`: seconds it flies to where the pointer aimed when it left; `nth`: one more than the bit that left before it, but for the
 *  first of a press; `at`: the place the shell was told of when it got there; `lands`: it met her there, null until the shell says. */
interface Parcel { x: number; y: number; vx: number; vy: number; age: number; due: number; nth: number; at: Aim | null; lands: boolean | null }

/** Seconds the drone lags behind the pointer, as in the game. */
const FOLLOW = 0.2;
/** Seconds without spraying after which the drone rests, and in which it is gone, as in the game; and until the sound of its leaving has faded. */
const RESTS = 5, GONE = 0.55, FADED = 1.1;
/** Seconds one motion of the drone runs into the next. */
const BLEND = 0.18;
/** How much smaller the drone is while it sprays: the game sends it ahead, towards the aim. */
const AHEAD = 0.8;
/** Metres a second the water leaves with, and by which its fall grows every second: slower than real water, so that its arc shows. */
const JET_SPEED = 4.4, FALL = 5.2;
/** Seconds the water flies on past where it was aimed when it meets nothing. */
const PAST = 0.7;
/** Seconds the water still shows after it met her. */
const MEETS = 0.02;
/** Seconds after which water that has stopped arriving is told of. */
const RUNS_DRY = 0.06;
/** The jet's width against the drone's, and the splash's: both are further from the user. */
const JET = 0.55, SPLASH_FAR = 0.33;
/** How much of the splash comes out to the user: half of its lumps fly into her, out of sight. */
const OUTWARD = { veil: 1, slow: 0.5, quick: 0.5, streaks: 1 };
/** How much of its light shows: she is to be seen through it, and its lumps are nearer here than in the game, where they are too small to tell. */
const SPRAY_LIGHT = { veil: 1, slow: 0.2, quick: 0.35, streaks: 0.6 };
/** The game's own scale of the splash. */
const SPLASH = 0.87;
/** Points a second at which one of the drone's motions of flight shows in full. */
const FULL_SPEED = 900;
/** Points a metre is for the drone, by her height on the screen (1.65 m). */
const METRE = { least: 190, most: 420 };

const PICTURE_VERT = `#version 300 es
layout(location = 0) in vec2 at; layout(location = 1) in vec2 uv;
out vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(at, 0.0, 1.0); }`;
const PICTURE_FRAG = `#version 300 es
precision mediump float;
in vec2 vUv; uniform sampler2D sheet; uniform float alpha;
out vec4 color;
void main() { color = texture(sheet, vUv) * alpha; }`;

const same = (a: Aim | null, b: Aim | null) => a?.x === b?.x && a?.y === b?.y;

/** A soft curve through `points`: a jet that is swung has one a frame, far apart. */
function curve(points: readonly Aim[]): Aim[] {
  return points.flatMap((b, i) => {
    const c = points[i + 1];
    if (!c) return [b];
    const a = points[i - 1] ?? b, d = points[i + 2] ?? c;
    return [0, 0.25, 0.5, 0.75].map((t) => {
      const along = (n: 'x' | 'y') => b[n] + t / 2 * (c[n] - a[n] + t * (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n] + t * (3 * (b[n] - c[n]) + d[n] - a[n])));
      return { x: along('x'), y: along('y') };
    });
  });
}

export class WaterScene {
  private readonly gl: WebGL2RenderingContext;
  private readonly drone: Drone;
  private readonly effects: Effects;
  /** The water at the pointer, in whole points, and the side it comes from, null while none is there; told at every frame. */
  private readonly reaching: (at: Aim | null, from: Side) => void;
  private readonly lost: (why: unknown) => void;
  private readonly picture;
  private readonly corners: WebGLBuffer;
  private readonly metre: number;
  private readonly vao: WebGLVertexArrayObject;
  private frame = 0;
  private readonly started = performance.now() / 1000;
  private last = this.started;

  /** Where the pointer aims, page points. */
  aim: Aim;
  /** The drone's side of the pointer. */
  side: Side;
  private pressed = false;
  private at: Aim;
  private speed: Aim = { x: 0, y: 0 };
  private clip: Clip = 'appear';
  private clipAt = this.started;
  private was: { clip: Clip; at: number } = { clip: 'appear', at: 0 };
  /** How far the drone has gone ahead to spray, 0 to 1. */
  private charge = 0;
  private gone: (() => void) | null = null;
  /** The water in the air, the last that left first. */
  private parcels: Parcel[] = [];
  /** The next one's `nth`. */
  private nth = 0;
  /** The last place the shell answered for, and whether the water meets her there. */
  private word: { at: Aim | null; lands: boolean } = { at: null, lands: false };
  /** Where and which way the water came down last. */
  private met: { at: Aim; way: Aim; when: number } | null = null;

  private constructor(gl: WebGL2RenderingContext, drone: Drone, effects: Effects, aim: Aim, height: number, reaching: WaterScene['reaching'], lost: WaterScene['lost']) {
    this.gl = gl;
    this.drone = drone;
    this.effects = effects;
    this.aim = aim;
    this.reaching = reaching;
    this.lost = lost;
    gl.canvas.addEventListener('webglcontextlost', lost);
    this.metre = clamp(height / 1.65, METRE.least, METRE.most);
    this.side = aim.x > window.innerWidth / 2 ? 'left' : 'right';
    this.at = this.place();
    this.picture = glProgram(gl, PICTURE_VERT, PICTURE_FRAG, ['sheet', 'alpha']);
    this.vao = gl.createVertexArray();
    this.corners = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    for (const i of [0, 1]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 2, gl.FLOAT, false, 16, i * 8);
    }
    gl.bindVertexArray(null);
    this.frame = requestAnimationFrame(this.step);
  }

  /** `height`: hers on the screen, which the drone's size goes by; `lost`: it can draw no more. */
  static async open(canvas: HTMLCanvasElement, aim: Aim, height: number, reaching: WaterScene['reaching'], lost: WaterScene['lost']): Promise<WaterScene> {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error('no WebGL2');
    const [drone, effects] = await Promise.all([Drone.load(gl), Effects.load(gl)]);
    return new WaterScene(gl, drone, effects, aim, height, reaching, lost);
  }

  set pressing(on: boolean) {
    if (on === this.pressed || this.gone) return;
    this.pressed = on;
    if (on) this.nth++;
    this.play(on ? 'spray' : 'idle');
  }

  /** The shell's answer for a place it was told of. */
  answered(at: Aim | null, lands: boolean): void {
    this.word = { at, lands };
    for (const p of this.parcels) if (p.at && p.lands === null && same(p.at, at)) p.lands = lands;
  }

  /** The drone flies off; resolves once it is gone. */
  leave(): Promise<void> {
    this.pressing = false;
    return new Promise((done) => {
      this.gone = done;
      this.play('leave');
      const m = this.metre, frame = { at: this.at, x: { x: m, y: 0 }, y: { x: 0, y: -m }, z: { x: 0, y: 0 } };
      for (const layer of ['gone', 'sparks', 'twinkles'] as const) this.effects.burst(layer, frame, this.last);
    });
  }

  stop(): void {
    cancelAnimationFrame(this.frame);
    this.gl.canvas.removeEventListener('webglcontextlost', this.lost);
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  private play(clip: Clip): void {
    const now = this.last;
    this.was = { clip: this.clip, at: this.time(now) };
    this.clip = clip;
    this.clipAt = now;
  }

  /** The seconds into the motion that plays; all but its coming and going repeat. */
  private time(now: number): number {
    const passed = now - this.clipAt, length = this.seconds(this.clip);
    return this.clip === 'appear' || this.clip === 'leave' ? Math.min(passed, length) : passed % length;
  }

  private seconds(clip: Clip): number { return this.drone.seconds(clip); }

  private place(): Aim {
    this.side = hoverSide(this.aim, this.side, this.metre, window.innerWidth);
    return hoverPlace(this.aim, this.side, this.metre, 1 - 0.12 * this.charge, { width: window.innerWidth, height: window.innerHeight });
  }

  private readonly step = (ms: number): void => {
    try {
      this.draw(ms);
    } catch (e) {
      this.lost(e);
    }
  };

  private draw(ms: number): void {
    const now = ms / 1000, dt = clamp(now - this.last, 0, 0.05), { gl } = this;
    this.last = now;
    const canvas = gl.canvas as HTMLCanvasElement, page = { x: canvas.clientWidth, y: canvas.clientHeight }, k = Math.min(window.devicePixelRatio, 2);
    if (canvas.width !== Math.round(page.x * k) || canvas.height !== Math.round(page.y * k)) {
      canvas.width = Math.round(page.x * k);
      canvas.height = Math.round(page.y * k);
    }
    if (this.clip === 'appear' && now - this.clipAt >= this.seconds('appear')) this.play('idle');
    if (this.clip === 'idle' && now - this.clipAt >= RESTS) this.play('relax');
    if (this.gone && now - this.clipAt >= FADED) {
      const done = this.gone;
      this.gone = null;
      done();
      return;
    }
    this.fly(dt);
    this.charge += ((this.pressed ? 1 : 0) - this.charge) * Math.min(1, dt * 9);
    const m = this.metre * (1 - (1 - AHEAD) * this.charge), dx = this.aim.x - this.at.x, dy = this.at.y - this.aim.y, far = Math.hypot(dx, dy) || 1;
    // What it aims at is behind it, as in the game: it is seen from behind, with the green of its wings.
    const deep = far * 1.5, ahead = [dx, dy, deep].map((v) => v / Math.hypot(dx, dy, deep)) as Vec3;
    const seen = this.drone.draw(this.poses(now), ahead, now - this.started);
    const spot = (v: Vec3) => ({ x: this.at.x + v[0] * m, y: this.at.y - v[1] * m });

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const lit = this.charge > 0.01 || this.parcels.length > 0 || this.effects.flying;
    if (lit) this.effects.begin(page);
    if (this.charge > 0.01) this.effects.hold('halo', spot(seen.middle), m, this.charge, page, now - this.started);
    this.water(now, dt, spot(seen.muzzle), m, page);
    if (lit) this.effects.end();
    const c = spot(seen.middle), r = REACH * m, left = this.clip === 'leave' ? clamp(1 - (now - this.clipAt) / GONE, 0, 1) : 1;
    const [x0, x1] = [c.x - r, c.x + r].map((x) => x / page.x * 2 - 1), [y0, y1] = [c.y + r, c.y - r].map((y) => 1 - y / page.y * 2);
    gl.useProgram(this.picture.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.drone.picture);
    gl.uniform1i(this.picture.at.sheet, 0);
    gl.uniform1f(this.picture.at.alpha, left);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0!, y0!, 0, 0, x1!, y0!, 1, 0, x0!, y1!, 0, 1, x1!, y1!, 1, 1]), gl.STREAM_DRAW);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    if (this.gone && this.effects.flying) {
      this.effects.begin(page);
      for (const layer of ['gone', 'sparks', 'twinkles'] as const) this.effects.drawBits(layer, now, page, now - this.started, 1);
      this.effects.end();
    }
    this.frame = requestAnimationFrame(this.step);
  }

  /** What the drone does, and over it how it leans into its flight. */
  private poses(now: number): Pose[] {
    const list: Pose[] = [{ ...this.was, share: 1 }, { clip: this.clip, at: this.time(now), share: Math.min(1, (now - this.clipAt) / BLEND) }];
    if (this.clip === 'appear' || this.clip === 'leave') return list;
    // It looks at the pointer: along the way there is ahead, across it is to its side.
    const dx = this.aim.x - this.at.x, dy = this.aim.y - this.at.y, long = Math.hypot(dx, dy) || 1, { x, y } = this.speed;
    const forth = (x * dx + y * dy) / long / FULL_SPEED, right = (y * dx - x * dy) / long / FULL_SPEED;
    for (const [clip, share] of [[forth > 0 ? 'forth' : 'back', Math.abs(forth)], [right > 0 ? 'right' : 'left', Math.abs(right)]] as const) {
      if (share > 0.02) list.push({ clip, at: (now - this.started) % this.seconds(clip), share: Math.min(0.85, share) });
    }
    return list;
  }

  /** A spring without a swing. */
  private fly(dt: number): void {
    const to = this.place(), k = 2 / FOLLOW, e = Math.exp(-k * dt);
    for (const axis of ['x', 'y'] as const) {
      const off = this.at[axis] - to[axis], push = (this.speed[axis] + k * off) * dt;
      this.at[axis] = to[axis] + (off + push) * e;
      this.speed[axis] = (this.speed[axis] - k * push) * e;
    }
  }

  /** The jet flies and falls: it trails behind a moving drone and lands where it was aimed when it left. */
  private water(now: number, dt: number, from: Aim, m: number, page: Aim): void {
    const fx = this.effects, time = now - this.started, fall = FALL * this.metre;
    if (this.pressed) {
      const dx = this.aim.x - from.x, dy = this.aim.y - from.y, due = Math.max(0.12, Math.hypot(dx, dy) / (JET_SPEED * this.metre));
      this.parcels.unshift({ x: from.x, y: from.y, vx: dx / due, vy: dy / due - fall * due / 2, age: 0, due, nth: this.nth++, at: null, lands: null });
    }
    const came: Parcel[] = [];
    let met = { x: 0, y: 0 }, way = { x: 0, y: 1 };
    this.parcels.forEach((p, i) => {
      if (i === 0 && this.pressed) return;
      p.x += p.vx * dt;
      p.y += p.vy * dt + fall * dt * dt / 2;
      p.vy += fall * dt;
      const was = p.age;
      p.age += dt;
      if (was < p.due && p.age >= p.due) {
        // Where it was when it was due, not where this frame ends.
        const over = p.age - p.due;
        met = { x: Math.round(p.x - p.vx * over), y: Math.round(p.y - p.vy * over + fall * over * over / 2) };
        const vy = p.vy - fall * over, v = Math.hypot(p.vx, vy) || 1;
        way = { x: p.vx / v, y: vy / v };
        came.push(p);
      }
    });
    if (came.length > 0) this.met = { at: met, way, when: now };
    for (const p of came) {
      p.at = met;
      if (same(met, this.word.at)) p.lands = this.word.lands;
    }
    const there = this.met && now - this.met.when < RUNS_DRY ? this.met : null;
    this.reaching(there && there.at, there && there.way.x < 0 ? 'right' : 'left');
    this.parcels = this.parcels.filter((p) => p.y < page.y + 60 && p.age < p.due + (p.lands ? MEETS : PAST));
    // One strip for each stretch without a gap: between two presses, and where water met her.
    let run: Parcel[] = [];
    const strip = () => {
      if (run.length > 1) {
        const way = curve(run);
        fx.line('dark', way, m * JET * 1.15, 0.75, 1, page, time);
        fx.line('dark', way, m * JET * 0.6, 0.75, 1, page, time * 1.3 + 5);
        fx.line('bright', way, m * JET * 0.8, 0.75, 0.4, page, time);
      }
      run = [];
    };
    for (const p of this.parcels) {
      if (run.length > 0 && run.at(-1)!.nth !== p.nth + 1) strip();
      run.push(p);
    }
    strip();
    this.splash(there && this.word.lands ? this.word.at : null, there?.way.x ?? 0, there?.way.y ?? 1, now, dt, page);
  }

  /** What the jet throws up at `end`, off her and back towards the drone and the user. */
  private splash(end: Aim | null, ux: number, uy: number, now: number, dt: number, page: Aim): void {
    const fx = this.effects, s = this.metre * SPLASH_FAR * SPLASH, time = now - this.started;
    for (const layer of ['veil', 'streaks', 'slow', 'quick'] as const) {
      if (end) fx.emit(layer, { at: end, x: { x: s, y: 0 }, y: { x: 0, y: -s }, z: { x: ux * -0.45 * s, y: uy * -0.45 * s } }, now, dt, OUTWARD[layer]);
    }
    fx.step(now, dt);
    for (const layer of ['veil', 'streaks', 'slow', 'quick'] as const) fx.drawBits(layer, now, page, time, SPRAY_LIGHT[layer]);
  }
}
