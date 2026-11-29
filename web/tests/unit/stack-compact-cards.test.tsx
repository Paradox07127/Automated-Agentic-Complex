import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stackDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/surfaces/stack');
const desktopDir = resolve(stackDir, '../desktop');

afterEach(() => {
  vi.restoreAllMocks();
});

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.tsx?$/.test(e.name)) yield p;
  }
}

describe('desktop system theme hook', () => {
  it('uses the shell hook; the stack keeps no theme hook of its own', () => {
    expect(existsSync(join(stackDir, 'useStackTheme.ts'))).toBe(false);
    expect(readFileSync(join(desktopDir, 'BubbleRoot.tsx'), 'utf8')).toContain("from '../../shell/useSystemTheme'");
  });
});

describe('compact cards', () => {
  it('import no deprecated ui component and no paper card', () => {
    const banned = /\b(Eyebrow|Emblem|PaperCard|KvTag|FoldRow|NeedBox)\b/;
    const hits = [...files(stackDir)].filter((f) => banned.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});
