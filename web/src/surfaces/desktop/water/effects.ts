// The layers of the game's water (game-ui/water/fx.json and fx/, written by game_ui_water.py): its materials by the formula of its effect shader, its
// line strips and particle emitters. Everything is placed in page points; the game's sizes are metres.
import { glProgram } from '../gl';
import { get, loadTexture } from './drone';

type Range = [number, number];
type Keys = number[][];
type Role = 'main' | 'disturb' | 'mask' | 'blend' | 'dissolve';
/** `srgb`: the game reads the picture's levels, also a mask's, as those of a screen and works in linear light. */
interface Slot { image: string; srgb: boolean; alpha: boolean; disturbed: boolean; scale: number[]; turn: number[]; speed: number[] }
interface Material { slots: Partial<Record<Role, Slot>>; adds: boolean; tint: number[]; blend: number[]; bright: Range; disturb: number[]; dissolve: Range }
interface Particles {
  loops: boolean; delay: number; lasts: number; most: number; life: Range; speed: Range; size: Range; height?: Range; gravity: Range; turn: Range; colour: [number[], number[]];
  rate: number; bursts: Range[]; stretch: number; shape?: { cone: boolean; angle: number; radius: number }; grows?: Keys; rgb?: Keys; alpha?: Keys; spin?: Keys;
  tiles?: Range; frames?: Keys; drag?: [number, number, number]; dissolves?: Keys;
}
interface Layer { material: string; line?: { width: number; curve: Keys; rgb: Keys; alpha: Keys }; particles?: Particles }
export type LayerName = 'dark' | 'bright' | 'halo' | 'veil' | 'streaks' | 'slow' | 'quick' | 'sparks' | 'twinkles' | 'gone';
interface EffectsFile {
  materials: Record<string, Material>;
  layers: Record<LayerName, Layer>;
}
export interface Point { x: number; y: number }
/** An effect's axes on the page, points a metre: x right, y up, z out of the surface it stands on. */
export interface Frame { at: Point; x: Point; y: Point; z: Point }

const ROLES = ['main', 'disturb', 'mask', 'blend', 'dissolve'] as const;
/** The game's frames a second, by which its emitters lose speed. */
const DRAG_RATE = 30;
const GRAVITY = 9.81;
/** How far light that only adds covers what is behind it: on a pale desktop it would not show. */
const COVER = 0.55;

// A corner: page point, texture place; colour; how far it is dissolved, and how much of it shows.
const VERT = `#version 300 es
layout(location = 0) in vec2 at; layout(location = 1) in vec2 uv; layout(location = 2) in vec4 tint; layout(location = 3) in vec2 gone;
uniform vec2 page;
out vec2 vUv; out vec4 vTint; out vec2 vGone;
void main() {
  vUv = uv; vTint = tint; vGone = gone;
  gl_Position = vec4(at.x / page.x * 2.0 - 1.0, 1.0 - at.y / page.y * 2.0, 0.0, 1.0);
}`;

// i: 0 main, 1 disturb, 2 mask, 3 blend, 4 dissolve. how[i]: there, its red is its alpha, disturbed. The game works in linear light.
const FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec4 vTint; in vec2 vGone;
uniform sampler2D t0, t1, t2, t3, t4;
uniform vec4 scale[5], turn[5]; uniform vec3 how[5]; uniform vec2 speed[5];
uniform vec4 tint, blend; uniform vec3 disturb; uniform vec2 bright, dissolve; uniform float time, adds;
out vec4 color;
vec2 place(int i, vec2 off) {
  vec2 uv = vUv + speed[i] * time - 0.5;
  uv = (vec2(dot(turn[i].xy, uv), dot(turn[i].zw, uv)) + 0.5) * scale[i].xy + scale[i].zw + off * how[i].z;
  return vec2(uv.x, 1.0 - uv.y);
}
vec4 look(int i, vec4 t) {
  if (how[i].x < 0.5) return vec4(1.0);
  return how[i].y > 0.5 ? vec4(1.0, 1.0, 1.0, t.r) : t;
}
void main() {
  vec2 off = vec2(0.0);
  if (how[1].x > 0.5) off = (texture(t1, place(1, vec2(0.0))).r * (1.0 + disturb.z) - disturb.z) * disturb.xy;
  vec4 main = tint * vTint * look(0, texture(t0, place(0, off))) * look(2, texture(t2, place(2, off)));
  vec3 c = main.rgb;
  if (how[3].x > 0.5) { vec4 b = look(3, texture(t3, place(3, off))); c += b.rgb * clamp((main.a + b.a) * blend.a, 0.0, 1.0) * blend.rgb; }
  float a = main.a;
  if (how[4].x > 0.5) a *= clamp((texture(t4, place(4, off)).r - ((dissolve.x + vGone.x) * 2.02 - 1.01)) * dissolve.y, 0.0, 1.0);
  c += max(c - bright.x, 0.0) * bright.y;
  a = clamp(a, 0.0, 1.0) * vGone.y;
  color = vec4(c * a, a * (1.0 - adds));
}`;

// The layers' light, gathered in linear light, as it shows on the screen.
const SHOW_VERT = `#version 300 es
out vec2 vUv;
void main() { vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1); gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0); }`;
const SHOW_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D light;
out vec4 color;
void main() {
  vec4 t = texture(light, vUv);
  vec3 l = t.rgb * 2.0, seen = pow(min(l * (1.0 + l / 100.0) / (1.0 + l), 1.0), vec3(1.0 / 2.2));
  color = vec4(seen, max(t.a, ${COVER} * max(seen.r, max(seen.g, seen.b))));
}`;

const NAMES = ['page', 'time', 'tint', 'blend', 'disturb', 'bright', 'dissolve', 'adds', ...ROLES.flatMap((_, i) => [`t${i}`, `scale[${i}]`, `turn[${i}]`, `how[${i}]`, `speed[${i}]`])];
/** Pixels a page point the light is gathered in, at most: eight bytes each. */
const FINE = 1.5;
/** Floats a corner. */
const STRIDE = 10;

const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const within = ([a, b]: Range) => mix(a, b, Math.random());

/** The value of column `n` at `t` of keys sorted by time. */
function at(keys: Keys | undefined, t: number, n = 1): number {
  if (!keys?.length) return 1;
  let i = keys.findIndex((k) => k[0]! >= t);
  if (i === 0) return keys[0]![n]!;
  if (i < 0) return keys.at(-1)![n]!;
  const a = keys[i - 1]!, b = keys[i]!;
  return mix(a[n]!, b[n]!, (t - a[0]!) / (b[0]! - a[0]! || 1));
}

/** A tile of a sheet without its edge, where its neighbours show through. */
const tile = (i: number, j: number, across: number, down: number) => [(i + 0.02) / across, (j + 0.02) / down, 0.96 / across, 0.96 / down];

interface Bit { layer: LayerName; born: number; life: number; x: number; y: number; vx: number; vy: number; size: number; height: number; turn: number; fall: number; tint: number[]; cell: number; spin: number; drag: number }

export class Effects {
  private readonly bits: Bit[] = [];
  private readonly owed: Partial<Record<LayerName, number>> = {};
  /** Bursts that are still to come. */
  private due: Array<{ layer: LayerName; at: number; ends: number; count: number; frame: Frame }> = [];
  private readonly vao: WebGLVertexArrayObject;
  private readonly corners: WebGLBuffer;
  private readonly show;
  private readonly light: WebGLTexture;
  private readonly target: WebGLFramebuffer;
  private size: Point = { x: 0, y: 0 };

  private readonly gl: WebGL2RenderingContext;
  private readonly file: EffectsFile;
  private readonly tex: ReadonlyMap<string, WebGLTexture>;
  private readonly program;

  private constructor(gl: WebGL2RenderingContext, file: EffectsFile, tex: ReadonlyMap<string, WebGLTexture>) {
    this.gl = gl;
    this.file = file;
    this.tex = tex;
    this.program = glProgram(gl, VERT, FRAG, NAMES);
    this.show = glProgram(gl, SHOW_VERT, SHOW_FRAG, ['light']);
    gl.getExtension('EXT_color_buffer_float');
    this.light = gl.createTexture();
    this.target = gl.createFramebuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    [[2, 0], [2, 8], [4, 16], [2, 32]].forEach(([size, from], i) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size!, gl.FLOAT, false, STRIDE * 4, from!);
    });
    gl.bindVertexArray(null);
  }

  static async load(gl: WebGL2RenderingContext): Promise<Effects> {
    const file = await get('fx.json').then((r) => r.json() as Promise<EffectsFile>);
    const images = new Map(Object.values(file.materials).flatMap((m) => Object.values(m.slots).map((s) => [s.image, s.srgb] as const)));
    return new Effects(gl, file, new Map(await Promise.all([...images].map(async ([name, srgb]) => [name, await loadTexture(gl, `fx/${name}.png`, srgb)] as const))));
  }

  /** Starts to gather the light of the layers that are drawn until `end`. */
  begin(page: Point): void {
    const { gl } = this, fine = Math.min(window.devicePixelRatio, FINE), x = Math.round(page.x * fine), y = Math.round(page.y * fine);
    if (this.size.x !== x || this.size.y !== y) {
      this.size = { x, y };
      // Not on the unit drawn with last: a layer without a picture there would read what it is drawn into.
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.light);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, x, y, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.light, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.viewport(0, 0, x, y);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Shows it on the canvas. */
  end(): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.useProgram(this.show.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.light);
    gl.uniform1i(this.show.at.light, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Whether any of the emitters' bits fly or are to come. */
  get flying(): boolean { return this.bits.length > 0 || this.due.length > 0; }

  /** Runs the looping emitter for `dt` seconds, at `share` of its rate. */
  emit(layer: LayerName, frame: Frame, now: number, dt: number, share = 1): void {
    const p = this.file.layers[layer].particles!;
    let owed = (this.owed[layer] ?? 0) + p.rate * share * dt;
    for (; owed >= 1; owed--) this.add(layer, p, frame, now);
    this.owed[layer] = owed;
  }

  /** Runs the emitter once from `now`. */
  burst(layer: LayerName, frame: Frame, now: number): void {
    const p = this.file.layers[layer].particles!, from = now + p.delay;
    this.due.push(...p.bursts.map(([t, count]) => ({ layer, at: from + t, ends: 0, count, frame })));
    if (p.rate > 0 && !p.loops) this.due.push({ layer, at: from, ends: from + p.lasts, count: 0, frame });
  }

  private add(layer: LayerName, p: Particles, f: Frame, now: number): void {
    if (this.bits.reduce((n, b) => n + Number(b.layer === layer), 0) >= p.most) return;
    // A point in the shape and the way out of it, in the effect's axes.
    const around = Math.random() * Math.PI * 2, s = p.shape;
    let way = [0, 0, 1], from = [0, 0, 0];
    if (s?.cone) {
      const out = Math.sqrt(Math.random()), lean = out * s.angle * Math.PI / 180;
      way = [Math.cos(around) * Math.sin(lean), Math.sin(around) * Math.sin(lean), Math.cos(lean)];
      from = [Math.cos(around) * out * s.radius, Math.sin(around) * out * s.radius, 0];
    } else if (s) {
      const z = Math.random() * 2 - 1, r = Math.sqrt(1 - z * z), far = Math.cbrt(Math.random()) * s.radius;
      way = [Math.cos(around) * r, Math.sin(around) * r, z];
      from = way.map((v) => v * far);
    }
    const page = (v: number[]) => ({ x: f.x.x * v[0]! + f.y.x * v[1]! + f.z.x * v[2]!, y: f.x.y * v[0]! + f.y.y * v[1]! + f.z.y * v[2]! });
    const metre = Math.hypot(f.y.x, f.y.y), start = page(from), go = page(way), speed = within(p.speed), k = Math.random(), size = within(p.size);
    this.bits.push({ layer, born: now, life: within(p.life), x: f.at.x + start.x, y: f.at.y + start.y, vx: go.x * speed, vy: go.y * speed, size: size * metre,
      height: (p.height ? within(p.height) : size) * metre, turn: within(p.turn), fall: within(p.gravity) * GRAVITY * metre, tint: p.colour[0].map((v, i) => mix(v, p.colour[1][i]!, k)),
      cell: Math.random(), spin: Math.random() * 2 - 1, drag: p.drag ? mix(p.drag[0], p.drag[1], Math.random()) * metre : Infinity });
  }

  /** Moves what flies by `dt` seconds. */
  step(now: number, dt: number): void {
    for (const d of this.due) {
      if (now < d.at) continue;
      const p = this.file.layers[d.layer].particles!;
      if (d.ends) this.emit(d.layer, d.frame, now, Math.min(now, d.ends) - Math.max(now - dt, d.at));
      else for (let i = 0; i < d.count; i++) this.add(d.layer, p, d.frame, now);
    }
    this.due = this.due.filter((d) => now < d.at || now < d.ends);
    let kept = 0;
    for (const b of this.bits) {
      const age = (now - b.born) / b.life, p = this.file.layers[b.layer].particles!;
      if (age >= 1) continue;
      b.vy += b.fall * dt;
      const speed = Math.hypot(b.vx, b.vy);
      if (speed > b.drag) {
        const k = mix(b.drag, speed, (1 - p.drag![2]) ** (dt * DRAG_RATE)) / speed;
        b.vx *= k;
        b.vy *= k;
      }
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      if (p.spin?.length) b.turn += at(p.spin, age) * b.spin * dt;
      this.bits[kept++] = b;
    }
    this.bits.length = kept;
  }

  /** The line strip along `way`, `metre` points a metre wide at its start and `far` of that at its end; `share` of its light. */
  line(layer: LayerName, way: readonly Point[], metre: number, far: number, share: number, page: Point, time: number): void {
    const { width, curve, rgb, alpha } = this.file.layers[layer].line!, last = way.length - 1, out: number[] = [];
    let before: number[][] | null = null;
    way.forEach((p, i) => {
      const u = i / last, a = way[Math.max(0, i - 1)]!, b = way[Math.min(last, i + 1)]!, long = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const half = width * at(curve, u) * metre * mix(1, far, u) / 2, nx = -(b.y - a.y) / long * half, ny = (b.x - a.x) / long * half;
      const tint = [at(rgb, u, 1), at(rgb, u, 2), at(rgb, u, 3), at(alpha, u)];
      const pair = [-1, 1].map((v) => [p.x + nx * v, p.y + ny * v, u, v / 2 + 0.5, ...tint, 0, share]);
      if (before) out.push(...before[0]!, ...before[1]!, ...pair[0]!, ...before[1]!, ...pair[1]!, ...pair[0]!);
      before = pair;
    });
    this.paint(layer, out, page, time);
  }

  /** The emitters' bits of one layer, `share` of their light. */
  drawBits(layer: LayerName, now: number, page: Point, time: number, share: number): void {
    const p = this.file.layers[layer].particles!, out: number[] = [], [across, down] = p.tiles ?? [1, 1], cells = across * down;
    for (const b of this.bits) {
      if (b.layer !== layer) continue;
      const age = (now - b.born) / b.life, grows = at(p.grows, age), cell = Math.min(cells - 1, Math.floor((p.frames ? at(p.frames, age) : b.cell) * cells));
      const tint = [0, 1, 2].map((i) => b.tint[i]! * at(p.rgb, age, i + 1)).concat(b.tint[3]! * at(p.alpha, age));
      const turn = p.stretch ? Math.atan2(b.vy, b.vx) + Math.PI / 2 : b.turn;
      out.push(...this.quad(b.x, b.y, b.size * grows / 2, b.height * grows * (p.stretch || 1) / 2, turn, tile(cell % across, down - 1 - Math.floor(cell / across), across, down),
        tint, p.dissolves ? at(p.dissolves, age) : 0, share));
    }
    this.paint(layer, out, page, time);
  }

  /** The one bit of an emitter that stays, `share` of its light. */
  hold(layer: LayerName, p: Point, metre: number, share: number, page: Point, time: number): void {
    const { size, colour } = this.file.layers[layer].particles!, half = size[0] * metre / 2;
    this.paint(layer, this.quad(p.x, p.y, half, half, 0, [0, 0, 1, 1], colour[0], 0, share), page, time);
  }

  private quad(x: number, y: number, w: number, h: number, turn: number, [u, v, du, dv]: number[], tint: number[], gone: number, share: number): number[] {
    const c = Math.cos(turn), s = Math.sin(turn);
    const [a, b, d, e] = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([i, j]) => [x + i! * w * c - j! * h * s, y + i! * w * s + j! * h * c,
      u! + (i! / 2 + 0.5) * du!, v! + (0.5 - j! / 2) * dv!, ...tint, gone, share]);
    return [...a!, ...b!, ...d!, ...b!, ...e!, ...d!];
  }

  private paint(layer: LayerName, corners: number[], page: Point, time: number): void {
    if (corners.length === 0) return;
    const { gl, program: { program, at: u } } = this, m = this.file.materials[this.file.layers[layer].material]!;
    gl.useProgram(program);
    gl.uniform2f(u.page!, page.x, page.y);
    gl.uniform1f(u.time!, time);
    gl.uniform4fv(u.tint!, m.tint);
    gl.uniform4fv(u.blend!, m.blend);
    gl.uniform3fv(u.disturb!, m.disturb);
    gl.uniform2fv(u.bright!, m.bright);
    gl.uniform2fv(u.dissolve!, m.dissolve);
    gl.uniform1f(u.adds!, Number(m.adds));
    ROLES.forEach((role, i) => {
      const s = m.slots[role];
      gl.uniform3f(u[`how[${i}]`]!, Number(!!s), Number(!!s?.alpha), Number(!!s?.disturbed));
      gl.uniform1i(u[`t${i}`]!, i);
      if (!s) return;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex.get(s.image)!);
      gl.uniform4fv(u[`scale[${i}]`]!, s.scale);
      gl.uniform4fv(u[`turn[${i}]`]!, s.turn);
      gl.uniform2fv(u[`speed[${i}]`]!, s.speed);
    });
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STREAM_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, corners.length / STRIDE);
    gl.bindVertexArray(null);
  }
}
