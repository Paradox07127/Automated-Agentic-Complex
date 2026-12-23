// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cloneKey, diff, scan } from '../../scripts/check-dup.mjs';

const BODY = 'const s = gl.createShader(type)!;\ngl.shaderSource(s, src);\ngl.compileShader(s);\nreturn s;';

const LIST = `export function ItemList({ items, onPick }: { items: { id: string; label: string; count: number }[]; onPick: (id: string) => void }) {
  const total = items.reduce((sum, item) => sum + item.count, 0);
  const sorted = [...items].sort((x, y) => y.count - x.count);
  return (
    <ul className="list">
      {sorted.map((item) => (
        <li key={item.id} className={item.count > 10 ? 'big' : 'small'}>
          <button type="button" onClick={() => onPick(item.id)}>
            <span className="label">{item.label}</span>
            <span className="count">{item.count}</span>
            <span className="share">{Math.round((item.count / total) * 100)}%</span>
          </button>
        </li>
      ))}
      <li className="total">{total}</li>
    </ul>
  );
}
`;

describe('check-dup', () => {
  it('keys a clone the same when it moves, its files swap or its comments and indent change', () => {
    const key = cloneKey({ file: 'src/a.ts', text: BODY }, { file: 'src/b.ts', text: BODY });
    const moved = cloneKey(
      { file: 'src/b.ts', text: `  // compiles one stage\n${BODY.replace(/\n/g, '\n    ')}` },
      { file: 'src/a.ts', text: `/* moved down */\n\n${BODY}` },
    );
    expect(moved).toBe(key);
    expect(key).toMatch(/^src\/a\.ts src\/b\.ts [0-9a-f]{16}$/);
  });

  it('keys a clone anew when its code or its pair of files changes', () => {
    const key = cloneKey({ file: 'src/a.ts', text: BODY }, { file: 'src/b.ts', text: BODY });
    const edited = BODY.replace('compileShader', 'deleteShader');
    expect(cloneKey({ file: 'src/a.ts', text: edited }, { file: 'src/b.ts', text: edited })).not.toBe(key);
    expect(cloneKey({ file: 'src/a.ts', text: BODY }, { file: 'src/c.ts', text: BODY })).not.toBe(key);
  });

  it('counts a second copy of a known clone between the same files as new', () => {
    expect(diff(['src/a.ts src/b.ts h1', 'src/a.ts src/b.ts h1', 'src/a.ts src/c.ts h2'], ['src/a.ts src/b.ts h1', 'src/a.ts src/c.ts h2', 'src/d.ts src/e.ts h3'])).toEqual({
      fresh: ['src/a.ts src/b.ts h1'],
      moved: [],
      gone: ['src/d.ts src/e.ts h3'],
    });
  });

  it('counts a known clone whose file was renamed, or whose code changed between the same files, as moved', () => {
    const renamed = diff(['src/a.ts src/kit.ts h1'], ['src/a.ts src/b.ts h1']);
    expect(renamed).toEqual({ fresh: [], moved: [{ from: 'src/a.ts src/b.ts h1', to: 'src/a.ts src/kit.ts h1' }], gone: [] });
    const edited = diff(['src/a.ts src/b.ts h2'], ['src/a.ts src/b.ts h1']);
    expect(edited).toEqual({ fresh: [], moved: [{ from: 'src/a.ts src/b.ts h1', to: 'src/a.ts src/b.ts h2' }], gone: [] });
  });

  it('pairs each gone clone with one new clone at most, the same text before the same files', () => {
    const found = ['src/a.ts src/b.ts h2', 'src/c.ts src/d.ts h1', 'src/a.ts src/b.ts h3'];
    expect(diff(found, ['src/a.ts src/b.ts h1'])).toEqual({
      fresh: ['src/a.ts src/b.ts h2', 'src/a.ts src/b.ts h3'],
      moved: [{ from: 'src/a.ts src/b.ts h1', to: 'src/c.ts src/d.ts h1' }],
      gone: [],
    });
  });

  it('finds a clone whose copy renames a variable', () => {
    // jscpd names files by their real path, and the temp directory may sit behind a symlink.
    const web = realpathSync(mkdtempSync(join(tmpdir(), 'check-dup-')));
    try {
      mkdirSync(join(web, 'src'));
      writeFileSync(join(web, 'src/List.tsx'), LIST, 'utf8');
      writeFileSync(join(web, 'src/Other.tsx'), LIST.replace('ItemList', 'RowList').replace(/\bitem\b/g, 'row'), 'utf8');
      const clones = scan(web);
      expect(clones?.map((c) => [c.a.file, c.b.file].sort())).toEqual([['src/List.tsx', 'src/Other.tsx']]);
    } finally {
      rmSync(web, { recursive: true, force: true });
    }
  });
});
