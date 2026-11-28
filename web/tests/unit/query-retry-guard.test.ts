import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const FACTORY = 'src/data/queryClient.ts';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return sources(p);
    return /\.tsx?$/.test(d.name) ? [p] : [];
  });
}

/** `file:line` of each line in src/ and tests/ that matches `re`, outside the factory. */
function hits(re: RegExp): string[] {
  return ['src', 'tests'].flatMap((d) => sources(join(ROOT, d))).flatMap((p) => {
    const rel = relative(ROOT, p).split('\\').join('/');
    if (rel === FACTORY) return [];
    return readFileSync(p, 'utf8').split('\n').flatMap((line, i) => (re.test(line) ? [`${rel}:${i + 1}`] : []));
  });
}

describe('query retry policy', () => {
  it('lives in the QueryClient factory alone: no per-query retry off', () => {
    expect(hits(/\bretry\s*:\s*false\b/)).toEqual([]);
  });

  it('every QueryClient comes from the factory, so tests read with the default the app uses', () => {
    expect(hits(/\bnew QueryClient\s*\(/)).toEqual([]);
  });
});
