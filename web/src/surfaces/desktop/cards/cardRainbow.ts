import { useEffect, type RefObject } from 'react';
import type { CardFaces, CardStyle } from '../../../bridge';
import type { WireCard } from './api';

// The game's rainbow layer (_PLAYINGCARD_RAINBOW) on an enhanced 2D card, as the game's UI card program (HGRP/UI/UIPlayingCard,
// pass Default) draws it: the whole card, its face or back, then the rainbow strip read through the noise and added over the
// card outside its suit art and rank glyph. One shared WebGL2 context draws a card; the caller's canvas takes a copy.

const VERT = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// uv is the game's: v up. Images are uploaded top row first, so a texture is read at v flipped.
const FRAG = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D baseMap, suitMap, rankMap, noiseMap, lutMap;
uniform vec3 baseColor, rankColor, tint;
uniform vec4 lutST, noiseST;
uniform bool face, hasNoise;
uniform float t, flow, intensity, affectBase, affectEmissive;
out vec4 color;
vec4 at(sampler2D s, vec2 u) { return texture(s, vec2(u.x, 1.0 - u.y)); }
void main() {
  vec3 base = baseColor * at(baseMap, uv).rgb;
  float coverage = 0.0;
  if (face) {
    vec4 suit = at(suitMap, uv), rank = at(rankMap, uv);
    base = mix(base, suit.rgb, suit.a);
    base = mix(base, rankColor * rank.rgb, rank.a);
    coverage = mix(suit.a, 1.0, rank.a);
  }
  float n = hasNoise ? at(noiseMap, uv * noiseST.xy + noiseST.zw).r : 0.5;
  vec4 L = at(lutMap, vec2(n + t * flow, 0.5) * lutST.xy + lutST.zw);
  vec3 Rk = L.rgb * L.a * tint * (1.0 - coverage);
  vec3 c = mix(base, Rk, affectBase * clamp(intensity, 0.0, 1.0)) + Rk * intensity * affectEmissive;
  color = vec4(max(1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, 0.0), 1.0);
}`;

const UNIFORMS = ['baseMap', 'suitMap', 'rankMap', 'noiseMap', 'lutMap', 'baseColor', 'rankColor', 'tint', 'lutST', 'noiseST', 'face', 'hasNoise', 't',
  'flow', 'intensity', 'affectBase', 'affectEmissive'] as const;

/** Unity's sRGB to linear for a material colour. */
export const srgbLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linear3 = (c: readonly number[]) => [srgbLinear(c[0]!), srgbLinear(c[1]!), srgbLinear(c[2]!)] as const;

/** What one card draws from: its images (URLs) and its material's values. Suit and rank only on a face. */
interface Card {
  base: string;
  suit: string | null;
  rank: string | null;
  baseColor: readonly number[];
  rankColor: readonly number[];
  look: NonNullable<CardStyle['rainbow']>;
}

type Textures = Record<'base' | 'suit' | 'rank' | 'noise' | 'lut', WebGLTexture | null>;

/** A linked program of the two shaders and where its `uniforms` are. */
export function glProgram<U extends string>(gl: WebGL2RenderingContext, vert: string, frag: string, uniforms: readonly U[]) {
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(program, s);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`program did not link: ${gl.getProgramInfoLog(program)}`);
  return { program, at: Object.fromEntries(uniforms.map((u) => [u, gl.getUniformLocation(program, u)])) as Record<U, WebGLUniformLocation | null> };
}

class Rainbow {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly at: Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;
  private readonly clamp: WebGLSampler;
  private readonly repeat: WebGLSampler;
  private readonly textures = new Map<string, Promise<WebGLTexture>>();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    ({ program: this.program, at: this.at } = glProgram(gl, VERT, FRAG, UNIFORMS));
    const sampler = (wrap: number) => {
      const s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap);
      return s;
    };
    this.clamp = sampler(gl.CLAMP_TO_EDGE);
    this.repeat = sampler(gl.REPEAT);
  }

  /** The image at `url` as an sRGB texture with mipmaps, its bytes as the file has them. */
  private texture(url: string): Promise<WebGLTexture> {
    let tex = this.textures.get(url);
    if (!tex) {
      const gl = this.gl;
      tex = fetch(url)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
        .then((b) => createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
        .then((bitmap) => {
          const t = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, t);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
          gl.generateMipmap(gl.TEXTURE_2D);
          bitmap.close();
          return t;
        });
      tex.catch(() => {
        console.error(`card rainbow: ${url} did not load`);
        this.textures.delete(url);
      });
      this.textures.set(url, tex);
    }
    return tex;
  }

  /** The card's textures once they are all in. */
  async load(card: Card): Promise<Textures> {
    const one = (url: string | null) => (url ? this.texture(url) : Promise.resolve(null));
    const [base, suit, rank, noise, lut] = await Promise.all([one(card.base), one(card.suit), one(card.rank), one(card.look.noise), one(card.look.lut)]);
    return { base, suit, rank, noise, lut };
  }

  /** Draws `card` at `t` seconds into `target` at its pixel size. */
  paint(target: HTMLCanvasElement, card: Card, tex: Textures, t: number) {
    const gl = this.gl, canvas = gl.canvas as OffscreenCanvas, W = target.width, H = target.height;
    const ctx = target.getContext('2d');
    if (!ctx || W === 0 || H === 0) return;
    if (canvas.width < W) canvas.width = W;
    if (canvas.height < H) canvas.height = H;
    gl.viewport(0, canvas.height - H, W, H);
    gl.useProgram(this.program);
    const { look } = card, at = this.at;
    // A unit the program does not read takes the base map, so every unit it names has a texture.
    ([['baseMap', tex.base, this.clamp], ['suitMap', tex.suit, this.clamp], ['rankMap', tex.rank, this.clamp], ['noiseMap', tex.noise, this.repeat],
      ['lutMap', tex.lut, this.repeat]] as const).forEach(([name, t, sampler], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t ?? tex.base);
      gl.bindSampler(i, sampler);
      gl.uniform1i(at[name], i);
    });
    gl.uniform3fv(at.baseColor, linear3(card.baseColor));
    gl.uniform3fv(at.rankColor, linear3(card.rankColor));
    // An [HDR] property in the game's shader: Unity uploads its value as it is.
    gl.uniform3fv(at.tint, look.tint);
    gl.uniform4fv(at.lutST, look.lutST);
    gl.uniform4fv(at.noiseST, look.noiseST);
    gl.uniform1i(at.face, card.suit ? 1 : 0);
    gl.uniform1i(at.hasNoise, tex.noise ? 1 : 0);
    gl.uniform1f(at.t, t);
    gl.uniform1f(at.flow, look.flow);
    gl.uniform1f(at.intensity, look.intensity);
    gl.uniform1f(at.affectBase, look.affectBase);
    gl.uniform1f(at.affectEmissive, look.affectEmissive);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(canvas, 0, 0, W, H, 0, 0, W, H);
  }
}

/** The shared renderer; null where there is no WebGL2. */
let shared: Rainbow | null | undefined;
function renderer(): Rainbow | null {
  if (shared === undefined) {
    try {
      const canvas = new OffscreenCanvas(1, 1);
      // Its textures and program die with it: the next card makes a new context.
      canvas.addEventListener('webglcontextlost', () => (shared = undefined), { once: true });
      shared = new Rainbow(canvas.getContext('webgl2', { antialias: false })!);
    } catch (e) {
      shared = null;
      console.error('card rainbow: no renderer', e);
    }
  }
  return shared;
}

/** The mounted cards whose rainbow flows, each redrawn every animation frame at the frame's time. */
const flowing = new Set<(t: number) => void>();
let frame = 0;
function tick(ms: number) {
  frame = 0;
  flowing.forEach((paint) => paint(ms / 1000));
  if (flowing.size > 0) frame = requestAnimationFrame(tick);
}

/** Draws the rainbow layer of `look` over the whole card into `ref`'s canvas: `card`'s face, or the back without a card. */
export function useCardRainbow(ref: RefObject<HTMLCanvasElement | null>, faces: CardFaces, look: CardStyle, card?: WireCard) {
  const suit = card ? faces.suit[card.suit][String(card.rank)]! : null;
  const rank = card ? faces.rank[String(card.rank)]! : null;
  const rankColor = card ? faces.rankColor[card.suit] : faces.rankColor.spades;
  const face = card !== undefined;
  useEffect(() => {
    const rainbow = look.rainbow;
    if (!rainbow) return;
    const canvas = ref.current, r = renderer();
    if (!canvas || !r) return;
    const spec: Card = { base: face ? look.face : look.back, suit, rank, baseColor: look.tint, rankColor, look: rainbow };
    let tex: Textures | null = null, alive = true;
    const paint = (t: number) => tex && r.paint(canvas, spec, tex, t);
    const sized = new ResizeObserver(([e]) => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(e!.contentRect.width * dpr);
      canvas.height = Math.round(e!.contentRect.height * dpr);
      paint(performance.now() / 1000);
    });
    sized.observe(canvas);
    void r.load(spec).then((t) => {
      if (!alive) return;
      tex = t;
      if (spec.look.flow === 0) return paint(performance.now() / 1000);
      flowing.add(paint);
      if (!frame) frame = requestAnimationFrame(tick);
    }, () => {});
    return () => {
      alive = false;
      sized.disconnect();
      flowing.delete(paint);
      if (flowing.size === 0 && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
  }, [ref, look, face, suit, rank, rankColor]);
}
