import { createContext, useContext, useEffect, useSyncExternalStore, type RefObject } from 'react';
import type { CardFaces, CardParallax, CardRainbow, CardStyle } from '../../../bridge';
import { fxCalm } from '../../../ui/fx/motion';
import { glProgram, srgbLinear } from '../gl';
import type { WireCard } from './api';

// The game's layers on an enhanced 2D card, as its UI card program (HGRP/UI/UIPlayingCard, pass Default) draws them: the whole
// card, its face or back, the parallax pattern (_PLAYINGCARD_PARALLAX: 1 to 5 copies growing out of the middle) under the suit
// art and rank glyph, and the rainbow strip (_PLAYINGCARD_RAINBOW) read through the noise and added over the card outside them.
// One shared WebGL2 context draws a card; the caller's canvas takes a copy.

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
uniform sampler2D baseMap, suitMap, rankMap, noiseMap, lutMap, parallaxMap, warpMap;
uniform vec3 parallaxTint;
uniform vec4 parallaxST, warpST;
uniform int steps;
uniform float warp, uvScale, atten, loopSpeed;
uniform vec3 baseColor, rankColor, tint;
uniform vec4 lutST, noiseST;
uniform bool face, hasNoise;
uniform float t, flow, intensity, affectBase, affectEmissive;
out vec4 color;
vec4 at(sampler2D s, vec2 u) { return texture(s, vec2(u.x, 1.0 - u.y)); }
void main() {
  vec3 base = baseColor * at(baseMap, uv).rgb;
  vec2 p0 = uv * parallaxST.xy + parallaxST.zw;
  for (int i = 0; i < steps; i++) {
    float f = fract(t * loopSpeed + float(i) / float(steps)), depth = f * float(steps);
    vec2 p = (p0 - 0.5) * pow(uvScale, depth) + 0.5;
    vec4 s = at(parallaxMap, p + (at(warpMap, p * warpST.xy + warpST.zw).xy * 2.0 - 1.0) * warp);
    base = mix(base, s.rgb * parallaxTint, s.a * pow(max(atten, 1e-5), depth) * clamp((1.0 - f) / 0.15, 0.0, 1.0));
  }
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
  'flow', 'intensity', 'affectBase', 'affectEmissive', 'parallaxMap', 'warpMap', 'parallaxTint', 'parallaxST', 'warpST', 'steps', 'warp', 'uvScale', 'atten', 'loopSpeed'] as const;

const linear3 = (c: readonly number[]) => [srgbLinear(c[0]!), srgbLinear(c[1]!), srgbLinear(c[2]!)] as const;

/** What one card draws from: its images (URLs) and its material's values. Suit and rank only on a face. */
interface Card {
  base: string;
  suit: string | null;
  rank: string | null;
  baseColor: readonly number[];
  rankColor: readonly number[];
  rainbow: CardRainbow | undefined;
  parallax: CardParallax | undefined;
}

type Textures = Record<'base' | 'suit' | 'rank' | 'noise' | 'lut' | 'pattern' | 'warp', WebGLTexture | null>;

class Layers {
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
        console.error(`card layers: ${url} did not load`);
        this.textures.delete(url);
      });
      this.textures.set(url, tex);
    }
    return tex;
  }

  /** The card's textures once they are all in. */
  async load({ base, suit, rank, rainbow, parallax }: Card): Promise<Textures> {
    const urls = { base, suit, rank, noise: rainbow?.noise, lut: rainbow?.lut, pattern: parallax?.map, warp: parallax?.noise };
    return Object.fromEntries(await Promise.all(Object.entries(urls).map(async ([k, url]) => [k, url ? await this.texture(url) : null]))) as Textures;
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
    const { rainbow, parallax } = card, at = this.at;
    // A unit the program does not read takes the base map, so every unit it names has a texture.
    ([['baseMap', tex.base, this.clamp], ['suitMap', tex.suit, this.clamp], ['rankMap', tex.rank, this.clamp], ['noiseMap', tex.noise, this.repeat],
      ['lutMap', tex.lut, this.repeat], ['parallaxMap', tex.pattern, this.repeat], ['warpMap', tex.warp, this.repeat]] as const).forEach(([name, t, sampler], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t ?? tex.base);
      gl.bindSampler(i, sampler);
      gl.uniform1i(at[name], i);
    });
    gl.uniform3fv(at.baseColor, linear3(card.baseColor));
    gl.uniform3fv(at.rankColor, linear3(card.rankColor));
    // An [HDR] property in the game's shader: Unity uploads its value as it is. Without a rainbow, its terms weigh nothing.
    gl.uniform3fv(at.tint, rainbow?.tint ?? [0, 0, 0]);
    gl.uniform4fv(at.lutST, rainbow?.lutST ?? [1, 1, 0, 0]);
    gl.uniform4fv(at.noiseST, rainbow?.noiseST ?? [1, 1, 0, 0]);
    gl.uniform1i(at.face, card.suit ? 1 : 0);
    gl.uniform1i(at.hasNoise, tex.noise ? 1 : 0);
    gl.uniform1f(at.t, t);
    gl.uniform1f(at.flow, rainbow?.flow ?? 0);
    gl.uniform1f(at.intensity, rainbow?.intensity ?? 0);
    gl.uniform1f(at.affectBase, rainbow?.affectBase ?? 0);
    gl.uniform1f(at.affectEmissive, rainbow?.affectEmissive ?? 0);
    gl.uniform1i(at.steps, parallax?.steps ?? 0);
    gl.uniform3fv(at.parallaxTint, linear3(parallax?.tint ?? [0, 0, 0]));
    gl.uniform4fv(at.parallaxST, parallax?.mapST ?? [1, 1, 0, 0]);
    gl.uniform4fv(at.warpST, parallax?.noiseST ?? [1, 1, 0, 0]);
    gl.uniform1f(at.warp, parallax?.strength ?? 0);
    gl.uniform1f(at.uvScale, parallax?.uvScale ?? 1);
    gl.uniform1f(at.atten, parallax?.atten ?? 1);
    gl.uniform1f(at.loopSpeed, parallax?.loop ?? 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(canvas, 0, 0, W, H, 0, 0, W, H);
  }
}

/** The shared renderer; null where there is no WebGL2. */
let shared: Layers | null | undefined;
/** The contexts lost so far, and the shown cards, which move to a new one after each. */
let losses = 0;
const shown = new Set<() => void>();
const watchLosses = (changed: () => void) => {
  shown.add(changed);
  return () => void shown.delete(changed);
};
function renderer(): Layers | null {
  if (shared === undefined) {
    try {
      const canvas = new OffscreenCanvas(1, 1);
      // Its textures and program die with it.
      canvas.addEventListener('webglcontextlost', () => {
        shared = undefined;
        losses++;
        shown.forEach((changed) => changed());
      }, { once: true });
      shared = new Layers(canvas.getContext('webgl2', { antialias: false })!);
    } catch (e) {
      shared = null;
      console.error('card layers: no renderer', e);
    }
  }
  return shared;
}

/** The mounted cards whose layers move, each redrawn every animation frame at the frame's time. */
const flowing = new Set<(t: number) => void>();
let frame = 0;
function tick(ms: number) {
  frame = 0;
  flowing.forEach((paint) => paint(ms / 1000));
  if (flowing.size > 0) frame = requestAnimationFrame(tick);
}

const watchCalm = (changed: () => void) => {
  const mo = new MutationObserver(changed);
  for (const el of [document.documentElement, document.body]) mo.observe(el, { attributes: true, attributeFilter: ['data-reduce-motion'] });
  return () => mo.disconnect();
};

/** Whether the cards inside hold their picture: under a dialog each new one would have the whole table blurred again. */
export const CardsStill = createContext(false);

/** Draws the layers of `look` over the whole card into `ref`'s canvas: `card`'s face, or the back without a card. */
export function useCardLayers(ref: RefObject<HTMLCanvasElement | null>, faces: CardFaces, look: CardStyle, card?: WireCard) {
  const suit = card ? faces.suit[card.suit][String(card.rank)]! : null;
  const rank = card ? faces.rank[String(card.rank)]! : null;
  const rankColor = card ? faces.rankColor[card.suit] : faces.rankColor.spades;
  const face = card !== undefined;
  const lost = useSyncExternalStore(watchLosses, () => losses);
  const calm = useSyncExternalStore(watchCalm, fxCalm);
  const still = useContext(CardsStill) || calm;
  useEffect(() => {
    const { rainbow } = look, parallax = look.parallax?.[face ? 'front' : 'back'];
    if (!rainbow && !parallax) return;
    const canvas = ref.current, r = renderer();
    if (!canvas || !r) return;
    const spec: Card = { base: face ? look.face : look.back, suit, rank, baseColor: look.tint, rankColor, rainbow, parallax };
    let tex: Textures | null = null, alive = true;
    const paint = (t: number) => tex && r.paint(canvas, spec, tex, t);
    const sized = new ResizeObserver(([e]) => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(e!.contentRect.width * dpr);
      canvas.height = Math.round(e!.contentRect.height * dpr);
      paint(calm ? 0 : performance.now() / 1000);
    });
    sized.observe(canvas);
    void r.load(spec).then((t) => {
      if (!alive) return;
      tex = t;
      if (still || (!rainbow?.flow && !parallax?.loop)) return paint(calm ? 0 : performance.now() / 1000);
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
  }, [ref, look, face, suit, rank, rankColor, lost, still, calm]);
}
