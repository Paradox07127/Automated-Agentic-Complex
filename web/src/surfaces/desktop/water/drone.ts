// The game's spray drone (game-ui/water/, written by game_ui_water.py): its mesh, one bone a vertex, and its motions as bone matrices.
import { clamp } from '../../../../../protocol/ui-bridge/values.mts';
import { glProgram } from '../gl';

const BASE = '/game-ui/water/';

export type Clip = 'appear' | 'idle' | 'spray' | 'leave' | 'relax' | 'forth' | 'back' | 'left' | 'right';
/** `share` of a motion, `at` seconds into it, over what is there. */
export interface Pose { clip: Clip; at: number; share: number }
type Part = { vertices: number; count: number; indices: number; index_count: number };
interface DroneFile {
  stride: number;
  mesh: Part;
  clips: Record<Clip, { at: number; frames: number; seconds: number }>;
  bones: number;
}
export type Vec3 = [number, number, number];

export const get = (name: string) => fetch(BASE + name).then((r) => (r.ok ? r : Promise.reject(new Error(`${name}: ${r.status}`))));

export async function loadTexture(gl: WebGL2RenderingContext, name: string, repeat: boolean, srgb = false): Promise<WebGLTexture> {
  const image = await get(name).then((r) => r.blob()).then((b) => createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }));
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE);
  image.close();
  return tex;
}

// The drone's axes are Unity's: x right, y up, z ahead; the view's are the same, z into the screen. `rows`: 3x4 bone matrices by rows.
const VERT = `#version 300 es
layout(location = 0) in vec3 pos; layout(location = 1) in vec3 normal; layout(location = 2) in vec2 uv; layout(location = 3) in float bone;
uniform vec4 rows[45]; uniform mat3 turn; uniform vec3 middle; uniform float reach, heart;
out vec3 vPos; out vec3 vNormal; out vec2 vUv; out float vAhead;
void main() {
  int b = int(bone) * 3;
  vec4 p = vec4(pos, 1.0);
  vec3 n = normal;
  vec3 at = vec3(dot(rows[b], p), dot(rows[b + 1], p), dot(rows[b + 2], p));
  vNormal = turn * vec3(dot(rows[b].xyz, n), dot(rows[b + 1].xyz, n), dot(rows[b + 2].xyz, n));
  vPos = turn * at - middle;
  vAhead = at.z - heart;
  vUv = vec2(uv.x, 1.0 - uv.y);
  float w = 1.0 + vPos.z * 0.35;
  gl_Position = vec4(vPos.xy / reach, vPos.z * 0.5 * w, w);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec3 vPos; in vec3 vNormal; in vec2 vUv; in float vAhead;
uniform sampler2D base, bump, glow, metal; uniform float time, formed;
out vec4 color;
vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }
// The room it hovers in: a pale sky over dark ground, with a soft window in front.
vec3 room(vec3 r, float rough) {
  float up = smoothstep(-0.55 - rough, 0.75 + rough, r.y);
  float window = pow(max(dot(r, normalize(vec3(-0.45, 0.65, -0.6))), 0.0), mix(60.0, 5.0, rough)) * mix(3.2, 0.7, rough);
  return mix(vec3(0.05, 0.06, 0.07), vec3(0.62, 0.7, 0.76), up) + window;
}
void main() {
  // It forms along its length in 0.35 s behind an edge of green light, as in the game.
  float edge = mix(-0.3, 0.3, formed / 0.35) - vAhead;
  if (edge < 0.0) discard;
  vec3 N = normalize(vNormal), px = dFdx(vPos), py = dFdy(vPos);
  vec2 ux = dFdx(vUv), uy = dFdy(vUv);
  vec3 T = normalize(px * uy.y - py * ux.y + 1e-9), B = normalize(cross(N, T));
  vec2 b = texture(bump, vUv).rg * 2.0 - 1.0;
  N = normalize(N + (T * b.x + B * b.y) * 0.8);
  vec3 V = vec3(0.0, 0.0, -1.0);
  if (dot(N, V) < 0.0) N = reflect(N, V);
  vec3 m = texture(metal, vUv).rgb, albedo = lin(texture(base, vUv).rgb);
  float metallic = m.r * 0.85, rough = clamp(1.0 - m.b * 0.85, 0.12, 1.0), facing = clamp(dot(N, V), 0.0, 1.0);
  vec3 L = normalize(vec3(-0.5, 0.75, -0.65));
  float key = max(dot(N, L), 0.0);
  vec3 f0 = mix(vec3(0.05), albedo, metallic), f = f0 + (1.0 - f0) * pow(1.0 - facing, 5.0) * (1.0 - rough);
  vec3 c = albedo * (1.0 - metallic) * (key * 1.5 + mix(vec3(0.16, 0.18, 0.2), vec3(0.42, 0.46, 0.5), N.y * 0.5 + 0.5)) + f * room(reflect(-V, N), rough);
  c += lin(texture(glow, vUv).rgb) * vec3(1.0, 1.0, 0.9) * 5.0 * (0.75 + 0.25 * sin(time * 6.2831853));
  c = mix(c, vec3(0.6, 1.2, 0.66), (1.0 - smoothstep(0.1, 0.55, formed)) * 0.8) + vec3(0.8, 2.2, 0.8) * (1.0 - smoothstep(0.0, 0.12, edge)) * step(formed, 0.55);
  color = vec4(pow(c / (1.0 + c * 0.25), vec3(1.0 / 2.2)), 1.0);
}`;

const UNIFORMS = ['rows', 'turn', 'middle', 'reach', 'heart', 'base', 'bump', 'glow', 'metal', 'time', 'formed'] as const;
/** Metres from its middle to the edge of its picture, and the picture's side in pixels. */
export const REACH = 0.46;
const SIDE = 768;
/** Metres from its middle to the muzzle. */
const NOZZLE = 0.17;

export interface DroneView {
  /** Its middle and its muzzle from where it hovers, in metres, y up; z into the screen. */
  middle: Vec3;
  muzzle: Vec3;
}

export class Drone {
  private readonly gl: WebGL2RenderingContext;
  private readonly file: DroneFile;
  private readonly data: ArrayBuffer;
  private readonly tex: Record<'base' | 'bump' | 'glow' | 'metal', WebGLTexture>;
  private readonly program;
  private readonly vao: WebGLVertexArrayObject;
  private readonly smooth: WebGLFramebuffer;
  private readonly plain: WebGLFramebuffer;
  /** Its picture, premultiplied, its middle in the centre. */
  readonly picture: WebGLTexture;
  private readonly rows: Float32Array;

  private constructor(gl: WebGL2RenderingContext, file: DroneFile, data: ArrayBuffer, tex: Drone['tex']) {
    this.gl = gl;
    this.file = file;
    this.data = data;
    this.tex = tex;
    this.program = glProgram(gl, VERT, FRAG, UNIFORMS);
    this.rows = new Float32Array(file.bones * 12);
    const { vertices, count, indices, index_count } = file.mesh;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(data, vertices, count * file.stride), gl.STATIC_DRAW);
    [[3, 0], [3, 12], [2, 24], [1, 32]].forEach(([size, at], i) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size!, gl.FLOAT, false, file.stride, at!);
    });
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(data, indices, index_count * 2), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.smooth = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.smooth);
    for (const [format, at] of [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT16, gl.DEPTH_ATTACHMENT]] as const) {
      const buffer = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, format, SIDE, SIDE);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, buffer);
    }
    this.picture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.picture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, SIDE, SIDE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    this.plain = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.plain);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.picture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  static async load(gl: WebGL2RenderingContext): Promise<Drone> {
    const [file, data, base, bump, glow, metal] = await Promise.all([
      get('drone.json').then((r) => r.json() as Promise<DroneFile>), get('drone.bin').then((r) => r.arrayBuffer()),
      ...['drone_d.jpg', 'drone_n.jpg', 'drone_e.jpg', 'drone_p.jpg'].map((n) => loadTexture(gl, n, true)),
    ] as [Promise<DroneFile>, Promise<ArrayBuffer>, ...Array<Promise<WebGLTexture>>]);
    return new Drone(gl, file, data, { base: base!, bump: bump!, glow: glow!, metal: metal! });
  }

  seconds(clip: Clip): number { return this.file.clips[clip].seconds; }

  /** `clip` at `at` seconds into the rows, `share` of it over what is there. */
  private pose(clip: Clip, at: number, share: number): void {
    const { at: start, frames, seconds } = this.file.clips[clip], size = this.rows.length;
    const f = clamp(at / seconds, 0, 1) * (frames - 1), i = Math.min(Math.floor(f), frames - 2), k = f - i;
    const a = new Float32Array(this.data, start + i * size * 4, size), b = new Float32Array(this.data, start + (i + 1) * size * 4, size);
    for (let n = 0; n < size; n++) this.rows[n]! += (a[n]! + (b[n]! - a[n]!) * k - this.rows[n]!) * share;
  }

  /** Draws its picture in `poses`, one over the other; it looks along `ahead` (view axes). `time`: seconds since it began to form. */
  draw(poses: readonly Pose[], ahead: Vec3, time: number): DroneView {
    const { gl, rows, program: { program, at: u } } = this;
    for (const p of poses) this.pose(p.clip, p.at, p.share);
    // Unity's left-handed axes: right is up × ahead.
    const [ax, ay, az] = ahead, flat = Math.hypot(ax, az) || 1;
    const right: Vec3 = [az / flat, 0, -ax / flat];
    const up: Vec3 = [ay * right[2] - az * right[1], az * right[0] - ax * right[2], ax * right[1] - ay * right[0]];
    const view = (x: number, y: number, z: number): Vec3 => [0, 1, 2].map((i) => right[i]! * x + up[i]! * y + ahead[i]! * z) as Vec3;
    const m = rows.length - 12, tip = (z: number) => view(rows[m + 3]! + rows[m + 2]! * z, rows[m + 7]! + rows[m + 6]! * z, rows[m + 11]! + rows[m + 10]! * z);
    const middle = tip(-NOZZLE), muzzle = tip(0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.smooth);
    gl.viewport(0, 0, SIDE, SIDE);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);
    gl.uniform4fv(u.rows, rows);
    gl.uniformMatrix3fv(u.turn, false, [...right, ...up, ...ahead]);
    gl.uniform3fv(u.middle, middle);
    gl.uniform1f(u.reach, REACH);
    gl.uniform1f(u.heart, rows[m + 11]! - rows[m + 10]! * NOZZLE);
    gl.uniform1f(u.time, time);
    gl.uniform1f(u.formed, Math.min(time, 1));
    (['base', 'bump', 'glow', 'metal'] as const).forEach((name, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[name]);
      gl.uniform1i(u[name], i);
    });
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, this.file.mesh.index_count, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.smooth);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.plain);
    gl.blitFramebuffer(0, 0, SIDE, SIDE, 0, 0, SIDE, SIDE, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { middle, muzzle };
  }
}
