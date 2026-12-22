import { useSyncExternalStore } from 'react';

// Her ink strokes drawn with the game's brush textures: each stroke is a triangle strip along its centre line whose texture
// runs along it, the texture's pressed start at the stroke's start and its dry tail over the stroke's dry end. One shared
// WebGL2 context draws a stroke set into its box; the caller copies the result into its own 2D canvas.

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };

/** One brush pass: its centre line, its width at each point, the fraction of its length from which the brush runs dry
 *  (1: never), and its part [at, at + span] of the draw time. */
export interface BrushLine {
  line: Point[];
  w: number[];
  dry: number;
  at: number;
  span: number;
}

/** A drop of ink: radius `r`, splat `cell` (0 to 3, the 2×2 sheet's row by row) turned by `turn` radians, landing at `at` of the
 *  draw time. */
export interface InkDrop {
  c: Point;
  r: number;
  cell: number;
  turn: number;
  at: number;
}

/** Where the ink lies in a stroke texture, as fractions of its size: it starts at u0, its pressed head ends at uh, its
 *  tail starts at ut and ends at u1; its body is vh of its height, centred at vc. Measured on the textures' alpha. */
interface StrokeTexture {
  tex: WebGLTexture;
  width: number;
  height: number;
  u0: number; uh: number; ut: number; u1: number;
  vc: number; vh: number;
}

const DRY = { u0: 0.04, uh: 0.22, ut: 0.48, u1: 0.95, vc: 0.51, vh: 0.3 };
const FULL = { u0: 0.05, uh: 0.16, ut: 0.84, u1: 0.95, vc: 0.51, vh: 0.48 };
/** The textured body is this much wider than the plain brush's ribbon: the texture's ragged edge eats into its band. */
const BODY = 1.1;
/** The bleed under a stroke: this much wider, at this opacity, read this many mip levels blurrier. */
const BLEED_WIDE = 1.15, BLEED_ALPHA = 0.22, BLEED_LOD = 3;
/** The press where the brush lands: up to this much wider, peaking this many stroke widths in. */
const PRESS = 0.45, PRESS_AT = 1;
/** A stroke without a dry tail lifts off to this share of its width over its last LIFT stroke widths. */
const LIFT_TIP = 0.2, LIFT = 3;
/** The wet tip that rides on the nib while a stroke draws in: this share of the stroke's width, the 2×2 splat sheet's
 *  round drop. */
const NIB = 0.65, NIB_CELL = 2;
/** How much paler the ink gets from a stroke's start to its end as the brush gives out its water. */
const WASH = 0.3;

const VERT = `#version 300 es
in vec2 pos; in vec2 uv; in vec2 t;
uniform vec4 box;
out vec2 vUv; out vec2 vT;
void main() {
  vUv = uv; vT = t;
  vec2 c = (pos - box.xy) / box.zw * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`;

// vT.x: the point's draw clock (0 to 1 over the stroke), vT.y: its share of the stroke's length.
const FRAG = `#version 300 es
precision mediump float;
in vec2 vUv; in vec2 vT;
uniform sampler2D tex; uniform vec4 ink; uniform float progress, lod;
out vec4 color;
void main() {
  float a = texture(tex, vUv, lod).a * ink.a;
  a *= 1.0 - smoothstep(progress - 0.015, progress, vT.x);
  a *= 1.0 - ${WASH.toFixed(2)} * smoothstep(0.0, 1.0, vT.y);
  color = vec4(ink.rgb * a, a);
}`;

/** Strokes shorter than this, page pixels, are drawn with the full texture whatever their dryness. */
const SHORT = 60;

const length = (line: Point[]) => line.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - line[i]!.x, p.y - line[i]!.y), 0);

const smooth = (lo: number, hi: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

/** The draw-in's share of a stroke's clock at `t` of its time: slow at the press, quicker through the sweep; linear for a
 *  pen. The curve the SVG brush's mask follows. */
const ease = (t: number, pen: boolean) => (pen ? t : t * (0.38 + 0.62 * t * (3 - 2 * t)));

export function normals(line: Point[]): Point[] {
  return line.map((_, i) => {
    const a = line[Math.max(0, i - 1)]!, b = line[Math.min(line.length - 1, i + 1)]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: -(b.y - a.y) / l, y: (b.x - a.x) / l };
  });
}

/** Arc length at each point of `line`, and the draw clock that slows at sharp turns as the SVG brush's does. */
function clocks(line: Point[]): { dist: number[]; clock: number[] } {
  const dist = [0], clock = [0];
  let previous = 0;
  for (let i = 1; i < line.length; i++) {
    const p = line[i - 1]!, q = line[i]!, angle = Math.atan2(q.y - p.y, q.x - p.x), len = Math.hypot(q.x - p.x, q.y - p.y);
    dist.push(dist[i - 1]! + len);
    clock.push(clock[i - 1]! + len + 12 * (i === 1 ? 0 : 1 - Math.cos(angle - previous)));
    previous = angle;
  }
  return { dist, clock };
}

/** The point of `line` and its width where its draw `clock` is at `progress` (0 to 1). */
function nibAt(b: BrushLine, clock: number[], progress: number): { p: Point; w: number } {
  const C = clock.at(-1)! || 1, target = progress * C;
  let i = 1;
  while (i < clock.length - 1 && clock[i]! < target) i++;
  const f = Math.min(1, Math.max(0, (target - clock[i - 1]!) / Math.max(1e-6, clock[i]! - clock[i - 1]!)));
  const a = b.line[i - 1]!, c = b.line[i]!;
  return { p: { x: a.x + (c.x - a.x) * f, y: a.y + (c.y - a.y) * f }, w: b.w[i - 1]! + (b.w[i]! - b.w[i - 1]!) * f };
}

/** The strip's vertices (x, y, u, v, clock, along) for `b` textured by `s`, `wide` times its width. */
function strip(b: BrushLine, s: StrokeTexture, wide: number): Float32Array {
  const { line } = b, n = normals(line), count = line.length;
  const { dist, clock } = clocks(line);
  const L = dist[count - 1]! || 1, C = clock[count - 1]! || 1;
  // The brush's stroke: pressed where it lands, and, without a dry tail, lifting off to a point (出锋).
  const wm = Math.max(...b.w);
  const w = b.w.map((v, i) => {
    const d = dist[i]!, press = 1 + PRESS * Math.exp(-(((d - PRESS_AT * wm) / (0.8 * wm)) ** 2));
    const lift = b.dry < 1 ? 1 : 1 - (1 - LIFT_TIP) * smooth(L - LIFT * wm, L, d);
    return v * press * lift;
  });
  // Texture pixels to page pixels, so the texture's body band is the stroke's widest.
  const k = (wm * BODY) / (s.vh * s.height);
  let head = (s.uh - s.u0) * s.width * k;
  let tail = b.dry < 1 ? (1 - b.dry) * L : (s.u1 - s.ut) * s.width * k;
  if (head + tail > 0.9 * L) {
    const f = (0.9 * L) / (head + tail);
    head *= f;
    tail *= f;
  }
  // The head and tail keep the texture's proportions; the middle stretches along its streaks.
  const u = (d: number) => d < head ? s.u0 + ((s.uh - s.u0) * d) / head
    : d > L - tail ? s.ut + ((s.u1 - s.ut) * (d - (L - tail))) / tail
      : s.uh + ((s.ut - s.uh) * (d - head)) / Math.max(1e-6, L - head - tail);
  // Curvature (turn per pixel, positive toward +n) over a few points either side: inside a bend tighter than the strip's
  // half width, the strip's inner edge would fold back over itself.
  const heading = n.map((m) => Math.atan2(-m.x, m.y));
  const bend = heading.map((_, i) => {
    const a = Math.max(0, i - 6), b2 = Math.min(count - 1, i + 6);
    let turn = heading[b2]! - heading[a]!;
    turn -= 2 * Math.PI * Math.round(turn / (2 * Math.PI));
    return turn / Math.max(1e-6, dist[b2]! - dist[a]!);
  });
  const out = new Float32Array(count * 12);
  for (let i = 0; i < count; i++) {
    const half = (w[i]! * BODY * wide) / s.vh;
    for (const v of [0, 1]) {
      let off = (v - s.vc) * half;
      if (off * bend[i]! > 0) off = Math.sign(off) * Math.min(Math.abs(off), 0.85 / Math.abs(bend[i]!));
      const o = (i * 2 + v) * 6;
      out[o] = line[i]!.x + n[i]!.x * off;
      out[o + 1] = line[i]!.y + n[i]!.y * off;
      out[o + 2] = u(dist[i]!);
      out[o + 3] = v;
      out[o + 4] = clock[i]! / C;
      out[o + 5] = dist[i]! / L;
    }
  }
  return out;
}

/** The farthest any ink lies off its centre line or drop centre: the margin a box round them needs. A drop's splat is a
 *  square up to 1.12 times its radius while it lands, turned any way. */
export function inkReach(lines: BrushLine[], drops: InkDrop[]): number {
  const w = Math.max(0, ...lines.flatMap((b) => b.w));
  return Math.max(w * (1 + PRESS) * BODY * BLEED_WIDE * (Math.max(DRY.vc, 1 - DRY.vc) / DRY.vh), ...drops.map((d) => d.r * 1.12 * Math.SQRT2)) + 2;
}

/** A square of half side `r` at `c`, turned by `turn` radians, showing splat `cell` of the 2×2 sheet; its clock is 0, so
 *  any progress shows it. */
function quad(c: Point, r: number, cell: number, turn: number): Float32Array {
  const out = new Float32Array(24), cos = Math.cos(turn), sin = Math.sin(turn);
  [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([x, y], i) => {
    out.set([c.x + r * (x! * cos - y! * sin), c.y + r * (x! * sin + y! * cos), ((cell % 2) + (x! + 1) / 2) / 2,
      (Math.floor(cell / 2) + (y! + 1) / 2) / 2, 0, 0], i * 6);
  });
  return out;
}

class InkRenderer {
  private readonly program: WebGLProgram;
  private readonly buffer: WebGLBuffer;
  private readonly at: Record<'box' | 'tex' | 'ink' | 'progress' | 'lod', WebGLUniformLocation | null>;

  private readonly gl: WebGL2RenderingContext;
  private readonly dry: StrokeTexture;
  private readonly full: StrokeTexture;
  private readonly splats: WebGLTexture;
  /** Each line's texture, strips and draw clock, built once: a draw in repaints the same lines every frame. */
  private readonly prepared = new WeakMap<BrushLine, { tex: WebGLTexture; bleed: Float32Array; body: Float32Array; clock: number[] }>();

  constructor(gl: WebGL2RenderingContext, dry: StrokeTexture, full: StrokeTexture, splats: WebGLTexture) {
    this.gl = gl;
    this.dry = dry;
    this.full = full;
    this.splats = splats;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const p = this.program = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.bindAttribLocation(p, 0, 'pos');
    gl.bindAttribLocation(p, 1, 'uv');
    gl.bindAttribLocation(p, 2, 't');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`ink program: ${gl.getProgramInfoLog(p)}`);
    this.at = { box: gl.getUniformLocation(p, 'box'), tex: gl.getUniformLocation(p, 'tex'), ink: gl.getUniformLocation(p, 'ink'),
      progress: gl.getUniformLocation(p, 'progress'), lod: gl.getUniformLocation(p, 'lod') };
    this.buffer = gl.createBuffer();
  }

  /** Draws `lines` and `drops` in `color` (0 to 1 each) into `target`, which covers `box` at its own pixel size, `ms` into a
   *  draw of `drawMs`; at once for drawMs 0. Returns whether any is still drawing in. */
  paint(target: CanvasRenderingContext2D, box: Box, lines: BrushLine[], drops: InkDrop[], color: [number, number, number],
    ms: number, drawMs: number, pen: boolean): boolean {
    const gl = this.gl, canvas = gl.canvas as OffscreenCanvas, W = target.canvas.width, H = target.canvas.height;
    if (canvas.width < W) canvas.width = W;
    if (canvas.height < H) canvas.height = H;
    gl.viewport(0, canvas.height - H, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4f(this.at.box, box.x, box.y, box.width, box.height);
    gl.uniform1i(this.at.tex, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    for (const i of [0, 1, 2]) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 2, gl.FLOAT, false, 24, i * 8);
    }
    const draw = (data: Float32Array, tex: WebGLTexture, progress: number, alpha: number, lod: number) => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform4f(this.at.ink, color[0], color[1], color[2], alpha);
      gl.uniform1f(this.at.progress, progress);
      gl.uniform1f(this.at.lod, lod);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, data.length / 6);
    };
    const share = (at: number, span: number) => (drawMs <= 0 ? 1 : Math.min(1, Math.max(0, (ms - drawMs * at) / (drawMs * span))));
    let drawing = false;
    for (const b of lines) {
      const t = share(b.at, b.span);
      if (t < 1) drawing = true;
      if (t <= 0 || b.line.length < 2) continue;
      const progress = t >= 1 ? 1.02 : ease(t, pen);
      const p = this.prepare(b);
      // The bleed spreads just behind the nib and darkens a little after it has passed.
      draw(p.bleed, p.tex, progress - 0.03, BLEED_ALPHA * (0.6 + 0.4 * t), BLEED_LOD);
      draw(p.body, p.tex, progress, 1, 0);
      if (t < 1) {
        // Just behind the reveal's soft front, so the drop sits on the ink, not ahead of it.
        const nib = nibAt(b, p.clock, Math.max(0, progress - 0.012)), r = nib.w * NIB;
        draw(quad(nib.p, r, NIB_CELL, 0), this.splats, 2, 0.9 * smooth(0, 0.1, t), 0);
      }
    }
    for (const d of drops) {
      const t = share(d.at, 0.35);
      if (t < 1) drawing = true;
      if (t <= 0) continue;
      // Lands a little large and settles, as the SVG drop's splat does.
      const r = d.r * (0.3 + 0.82 * smooth(0, 0.6, t) - 0.12 * smooth(0.6, 1, t));
      draw(quad(d.c, r, d.cell, d.turn), this.splats, 2, smooth(0, 0.4, t), 0);
    }
    target.clearRect(0, 0, W, H);
    target.drawImage(canvas, 0, 0, W, H, 0, 0, W, H);
    return drawing;
  }

  private prepare(b: BrushLine) {
    let p = this.prepared.get(b);
    if (!p) {
      // The dry texture's heavy head and long tail need room: a short stroke (an arrow's head) takes the tapered one.
      const s = b.dry < 1 && length(b.line) > SHORT ? this.dry : this.full;
      // On the full texture the stroke has no dry tail and lifts off as one that never runs dry.
      const line = s === this.dry ? b : { ...b, dry: 1 };
      p = { tex: s.tex, bleed: strip(line, s, BLEED_WIDE), body: strip(line, s, 1), clock: clocks(b.line).clock };
      this.prepared.set(b, p);
    }
    return p;
  }
}

function image(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`ink texture ${url} did not load`));
    img.src = url;
  });
}

/** The shared renderer: undefined while its textures load; null where there is no WebGL2 or no game brush art (a build
 *  without the private art, the unit tests), where the caller draws its plain brush. */
let ready: InkRenderer | null | undefined = typeof OffscreenCanvas === 'undefined' ? null : undefined;
let loading = false;
const listeners = new Set<() => void>();

export function inkRendererNow(): InkRenderer | null | undefined {
  if (ready === undefined && !loading) {
    loading = true;
    void load().catch(() => null).then((r) => {
      ready = r;
      listeners.forEach((f) => f());
    });
  }
  return ready;
}

/** inkRendererNow, re-rendering its caller once the textures are in. */
export function useInkRenderer(): InkRenderer | null | undefined {
  return useSyncExternalStore((f) => (listeners.add(f), () => void listeners.delete(f)), inkRendererNow);
}

async function load(): Promise<InkRenderer | null> {
  const canvas = new OffscreenCanvas(1, 1);
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: true });
  if (!gl) return null;
  const imgs = await Promise.all(['stroke-dry', 'stroke-full', 'splats'].map((n) => image(`/game-ui/ink/${n}.png`)));
  const upload = (img: HTMLImageElement) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  };
  const [dry, full, splats] = imgs as [HTMLImageElement, HTMLImageElement, HTMLImageElement];
  const r = new InkRenderer(gl, { tex: upload(dry), width: dry.width, height: dry.height, ...DRY },
    { tex: upload(full), width: full.width, height: full.height, ...FULL }, upload(splats));
  // A lost context is not restored without preventDefault: the next caller loads a renderer on a new canvas instead.
  canvas.addEventListener('webglcontextlost', () => {
    if (ready !== r) return;
    ready = undefined;
    loading = false;
    listeners.forEach((f) => f());
  });
  return r;
}
