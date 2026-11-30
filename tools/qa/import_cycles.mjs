// Load-time import cycles among a TypeScript tree's own files, which the Electron and web unit tests keep at none.
// `import type` / `export type` are erased before anything runs, and a dynamic `import()` loads on demand, so neither
// is an edge; Vite's `import.meta.glob(…, { eager: true })` is a static import of every file it matches.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const SOURCE = /\.(ts|tsx|mts|cts)$/;
const DECLARATION = /\.d\.(ts|mts|cts)$/;
// On lex()'s code: `import … from "<n>"`, `export … from "<n>"` and a bare `import "<n>"`. The clause before `from`
// holds names, braces, commas and `*` and no other import or export, so it ends inside its own statement.
const SPECIFIER = /\b(?:import|export)(?![\w$])\s*(type(?![\w$])\s*)?(?:(?!\b(?:import|export)\b)[\w$\s{},*])*?\bfrom\s*"(\d+)"|\bimport\s*"(\d+)"/g;

// `import.meta.glob(<pattern or [patterns]>, { … eager: true … })` on lex()'s code.
// The type argument may nest one level (`<Record<string, unknown>>`); the options may end with a trailing comma.
const EAGER_GLOB = /\bimport\.meta\.glob\s*(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*(\[[^\]]*\]|"\d+")\s*,\s*\{([^}]*\beager\s*:\s*true\b[^}]*)\}\s*,?\s*\)/g;
// After one of these, a `/` opens a regular expression; after a name, a number, `)`, `]` or `}` it divides.
const BEFORE_REGEX = /[(,=:[!&|?{};+\-*%<>~^]/;
const KEYWORD_BEFORE_REGEX = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/** The text without comments, each string or template literal as `"<its index in strings>"` and each regular
 *  expression as `/ /`, so that nothing inside a literal reads as code. */
function lex(text) {
  let code = '';
  const strings = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) break;
      code += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i += 1;
      code += ' ';
    } else if (c === "'" || c === '"' || c === '`') {
      // A quoted string ends at its line's end; JSX text may hold a lone apostrophe.
      let s = '', j = i + 1;
      for (; j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n'); j += 1) {
        if (text[j] === '\\') j += 1;
        s += text[j] ?? '';
      }
      strings.push(s);
      code += `"${strings.length - 1}"`;
      i = text[j] === '\n' ? j - 1 : j;
    } else if (c === '/' && opensRegex(code)) {
      let j = i + 1, inClass = false;
      for (; j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/'); j += 1) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
      }
      code += '/ /';
      i = text[j] === '\n' ? j - 1 : j;
    } else {
      code += c;
    }
  }
  return { code, strings };
}

function opensRegex(code) {
  let k = code.length - 1;
  while (k >= 0 && /\s/.test(code[k])) k -= 1;
  return k < 0 || BEFORE_REGEX.test(code[k]) || KEYWORD_BEFORE_REGEX.test(code.slice(Math.max(0, k - 10), k + 1));
}

/** A glob pattern relative to `from`'s directory as a path RegExp: `**` spans folders, `*` and `?` stay in one. A
 *  root-relative pattern, a `{a,b}` alternative, a `[…]` class or an extglob throws: the graph would miss its edges. */
function globPattern(from, pattern) {
  if (pattern.startsWith('/') || /[{}[\]()]/.test(pattern)) throw new Error(`${from}: unsupported import.meta.glob pattern ${pattern}`);
  const abs = resolve(dirname(from), pattern).split('\\').join('/');
  const body = abs.replace(/[.+^$|\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${body}$`);
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : SOURCE.test(e.name) && !DECLARATION.test(e.name) ? [join(dir, e.name)] : []);
}

/** The file a relative specifier names: as written, as the source a `.js`/`.mjs`/`.cjs` name compiles from, with a
 *  source extension, or its directory's index. */
function target(from, spec) {
  const base = resolve(dirname(from), spec);
  const tries = [base, base.replace(/\.(m|c)?js$/, '.$1ts'), base.replace(/\.jsx?$/, '.tsx'),
    ...['.ts', '.tsx', '.mts', '.cts'].map((x) => base + x), ...['index.ts', 'index.tsx', 'index.mts', 'index.cts'].map((x) => join(base, x))];
  return tries.find((p) => SOURCE.test(p) && !DECLARATION.test(p) && existsSync(p) && statSync(p).isFile()) ?? null;
}

export function importGraph(root) {
  const graph = new Map(), all = files(resolve(root));
  const posix = (p) => p.split('\\').join('/');
  for (const file of all) {
    const { code, strings } = lex(readFileSync(file, 'utf8'));
    const edges = new Set();
    for (const m of code.matchAll(SPECIFIER)) {
      if (m[1]) continue;
      const spec = strings[m[2] ?? m[3]];
      const to = spec.startsWith('.') ? target(file, spec) : null;
      if (to) edges.add(to);
    }
    for (const m of code.matchAll(EAGER_GLOB)) {
      // A base or a query (`?raw`, `?url`) changes what the patterns import.
      if (/\b(?:base|query|as)\s*:/.test(m[2])) throw new Error(`${file}: unsupported import.meta.glob options {${m[2]}}`);
      const patterns = [...m[1].matchAll(/"(\d+)"/g)].map((p) => strings[p[1]]);
      const take = patterns.filter((p) => !p.startsWith('!')).map((p) => globPattern(file, p));
      const drop = patterns.filter((p) => p.startsWith('!')).map((p) => globPattern(file, p.slice(1)));
      for (const other of all) {
        const path = posix(other);
        if (other !== file && take.some((r) => r.test(path)) && !drop.some((r) => r.test(path))) edges.add(other);
      }
    }
    graph.set(file, edges);
  }
  return graph;
}

/** Strongly connected components with more than one file (Tarjan), each sorted, paths relative to root. */
export function cycles(root) {
  const graph = importGraph(root);
  const index = new Map(), low = new Map(), stack = [], on = new Set(), out = [];
  let next = 0;
  const visit = (v) => {
    index.set(v, next); low.set(v, next); next += 1; stack.push(v); on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const part = [];
      let w;
      do { w = stack.pop(); on.delete(w); part.push(w); } while (w !== v);
      if (part.length > 1) out.push(part.map((p) => relative(resolve(root), p).split('\\').join('/')).sort());
    }
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return out;
}
