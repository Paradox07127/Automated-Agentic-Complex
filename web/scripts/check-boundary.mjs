// Lists production modules that import a demo module (mock data, the fake bridge, demo presets); exits 1 on any.
// Imports counted: static and type-only `import` / `export … from`, `import()` (also `typeof import()`), and `import.meta.glob` patterns.
// Comment lines are skipped.
// Also lists code and CSS outside src/ui that names the game sprite kit (UI_ONLY): pages reach the sprites only through ui pieces.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Whether a module (path from the web root, `src/…`) is demo code. */
export function inside(rel) {
  return (
    /^src\/(mock|bridge\/fake)\//.test(rel) || /\.demos\.tsx?$/.test(rel) || /^src\/pages\/[^/]+\/demos\.ts$/.test(rel)
  );
}

/** [file, specifier, reason]: imports into the boundary that the build already keeps out of the shipped app. */
export const EXCEPTIONS = [
  ['src/bridge/index.ts', './fake', 'the fake bridge type, the MODE === test import and the import guarded by MODE !== app'],
  ['src/shell/registry.ts', '../pages/*/demos.ts', 'the page presets glob sits behind MODE !== app'],
];

/** Text only modules under src/ui may hold: the sprite kit's URL root and the selector its CSS lays sprites under. */
const UI_ONLY = ['/game-ui/kit/', 'html[data-kit]'];

const CODE = /\.(ts|tsx|js|jsx|mjs|mts)$/;
const STYLE = /\.css$/;

function* walk(dir, re = CODE) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, re);
    else if (re.test(e.name)) yield p;
  }
}

const PATTERNS = [
  [/^\s*import\s*['"]([^'"\n]+)['"]/gm, 'import'],
  [/\bfrom\s*['"]([^'"\n]+)['"]/g, 'import'],
  [/\bimport\s*\(\s*['"`]([^'"`\n]+)['"`]\s*\)/g, 'import'],
  [/\bimport\.meta\.glob\b[^(]*\(\s*(\[[^\]]*\]|'[^'\n]*'|"[^"\n]*")/g, 'glob'],
];

/** [line, specifier, kind] of every import in a source file; kind `glob` is an `import.meta.glob` pattern. */
export function imports(src) {
  // Blank out comment lines so their text cannot match, keeping line numbers.
  const code = src
    .split('\n')
    .map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? '' : l))
    .join('\n');
  const out = [];
  for (const [re, kind] of PATTERNS) {
    for (const m of code.matchAll(re)) {
      const line = code.slice(0, m.index).split('\n').length;
      const specs = kind === 'glob' ? [...m[1].matchAll(/['"]([^'"\n]+)['"]/g)].map((g) => g[1]) : [m[1]];
      for (const s of specs) out.push([line, s, kind]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function globRegex(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += pattern[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+?^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Modules (paths from the web root) that one import of `from` reaches; empty for packages. */
function targets(from, spec, kind, files) {
  if (!spec.startsWith('.')) return [];
  const base = posix.join(posix.dirname(from), spec.replace(/\?.*$/, ''));
  if (kind === 'glob') {
    const re = globRegex(base);
    return files.filter((f) => re.test(f));
  }
  const tries = [base, ...['.ts', '.tsx', '.js', '/index.ts', '/index.tsx'].map((x) => base + x)];
  return tries.filter((t) => files.includes(t)).slice(0, 1);
}

/** Checks every module under `srcDir`: `file:line  -> specifier` for each import of a module outside the boundary into it. */
export function run(srcDir) {
  const root = dirname(srcDir);
  const files = [...walk(srcDir)].map((f) => relative(root, f).split('\\').join('/'));
  const violations = [];
  for (const file of files) {
    if (inside(file)) continue;
    for (const [line, spec, kind] of imports(readFileSync(join(root, file), 'utf8'))) {
      if (EXCEPTIONS.some(([f, s]) => f === file && s === spec)) continue;
      if (!targets(file, spec, kind, files).some(inside)) continue;
      violations.push(`${file}:${line}  -> ${spec}`);
    }
  }
  for (const file of [...walk(srcDir, CODE), ...walk(srcDir, STYLE)].map((f) => relative(root, f).split('\\').join('/'))) {
    if (file.startsWith('src/ui/')) continue;
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .forEach((l, i) => {
        for (const s of UI_ONLY) if (l.includes(s)) violations.push(`${file}:${i + 1}  uses ${s}`);
      });
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const violations = run(fileURLToPath(new URL('../src', import.meta.url)));
  for (const v of violations) console.error(v);
  const n = violations.length;
  console.log(n === 0 ? 'CHECK-BOUNDARY ok' : `CHECK-BOUNDARY fail ${n}`);
  process.exit(n === 0 ? 0 : 1);
}
