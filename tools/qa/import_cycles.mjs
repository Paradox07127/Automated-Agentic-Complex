// Load-time import cycles among a TypeScript tree's own files, which the Electron and web unit tests keep at none.
// `import type` / `export type` are erased before anything runs, and a dynamic `import()` loads on demand, so neither
// is an edge; Vite's `import.meta.glob(…, { eager: true })` is a static import of every file it matches.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const SOURCE = /\.(ts|tsx|mts)$/;
// `import … from '…'`, `export … from '…'` and a bare `import '…'`; a type-only form is dropped below.
const SPECIFIER = /\b(import|export)\s+(type\s+)?[^'";()]*?\bfrom\s*['"](\.[^'"]+)['"]|\bimport\s+['"](\.[^'"]+)['"]/g;

// `import.meta.glob(<pattern or [patterns]>, { … eager: true … })`.
// The type argument may nest one level (`<Record<string, unknown>>`); the options may end with a trailing comma.
const EAGER_GLOB = /\bimport\.meta\.glob\s*(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")\s*,\s*\{[^}]*\beager\s*:\s*true\b[^}]*\}\s*,?\s*\)/g;

/** The text without comments; a `//` or `/*` inside a string or template literal is kept. */
function uncommented(text) {
  let out = '', quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      out += c;
      if (c === '\\') { out += text[i + 1] ?? ''; i += 1; } else if (c === quote) quote = null;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      if (c === "'" || c === '"' || c === '`') quote = c;
      out += c;
    }
  }
  return out;
}

/** A glob pattern relative to `from`'s directory as a path RegExp: `**` spans folders, `*` stays in one. A root-relative
 *  pattern or a `{a,b}` alternative throws: the graph would miss its edges. */
function globPattern(from, pattern) {
  if (pattern.startsWith('/') || /[{}]/.test(pattern)) throw new Error(`${from}: unsupported import.meta.glob pattern ${pattern}`);
  const abs = resolve(dirname(from), pattern).split('\\').join('/');
  const body = abs.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${body}$`);
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : SOURCE.test(e.name) && !e.name.endsWith('.d.ts') ? [join(dir, e.name)] : []);
}

/** The file a relative specifier names: as written, or with a source extension, or its directory's index. */
function target(from, spec) {
  const base = resolve(dirname(from), spec);
  const tries = [base, ...['.ts', '.tsx', '.mts'].map((x) => base + x), ...['index.ts', 'index.tsx'].map((x) => join(base, x))];
  return tries.find((p) => SOURCE.test(p) && existsSync(p) && statSync(p).isFile()) ?? null;
}

export function importGraph(root) {
  const graph = new Map(), all = files(resolve(root));
  const posix = (p) => p.split('\\').join('/');
  for (const file of all) {
    const text = uncommented(readFileSync(file, 'utf8'));
    const edges = new Set();
    for (const m of text.matchAll(SPECIFIER)) {
      if (m[2]) continue;
      const to = target(file, m[3] ?? m[4]);
      if (to) edges.add(to);
    }
    for (const m of text.matchAll(EAGER_GLOB)) {
      const patterns = [...m[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((p) => p[1] ?? p[2]);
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
