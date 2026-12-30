import { globSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// A loop over any other property repaints on every frame, which keeps about 150 MB of graphics memory in use while it runs.
const MOVES = new Set(['transform', 'translate', 'scale', 'rotate', 'opacity', 'animation-timing-function']);
// A dash offset has no moved equivalent; it runs only on the broken wire under the pointer.
const KNOWN = new Set(['src/ui/canvas/CanvasWires.module.css march']);

const files = globSync('src/**/*.css').map((path) => ({ path: path.replaceAll('\\', '/'), css: readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '') }));
const frames = (css: string) => new Map([...css.matchAll(/@keyframes ([\w-]+) \{([\s\S]*?)\n\}/g)].map((m) => [m[1]!, m[2]!]));

it('an endless animation only moves, turns, scales or fades', () => {
  const shared = frames(files.find((f) => f.path === 'src/design/base.css')!.css);
  const bad: string[] = [];
  let seen = 0;
  for (const { path, css } of files) {
    const own = frames(css);
    for (const [, value] of css.matchAll(/animation:([^;]*\binfinite\b[^;]*);/g))
      for (const part of value!.split(/,(?![^(]*\))/).filter((p) => /\binfinite\b/.test(p))) {
        const name = /^\s*(?:var\(--([\w-]+)\)|([\w-]+))/.exec(part)!;
        const body = name[1] ? shared.get(name[1]) : own.get(name[2]!);
        expect(body, `${path}: keyframes of ${part.trim()}`).toBeDefined();
        seen += 1;
        const rule = `${path} ${name[1] ?? name[2]}`;
        if (!KNOWN.has(rule)) for (const [, prop] of body!.matchAll(/^\s*([\w-]+):/gm)) if (!MOVES.has(prop!)) bad.push(`${rule}: ${prop}`);
      }
  }
  expect(seen).toBeGreaterThan(20);
  expect([...new Set(bad)]).toEqual([]);
});
