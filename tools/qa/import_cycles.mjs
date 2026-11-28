// Load-time import cycles among a TypeScript tree's own files, which the Electron and web unit tests keep at none.
// `import type` / `export type` are erased before anything runs, and a dynamic `import()` loads on demand, so neither
// is an edge.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const SOURCE = /\.(ts|tsx|mts)$/;
// `import … from '…'`, `export … from '…'` and a bare `import '…'`; a type-only form is dropped below.
const SPECIFIER = /\b(import|export)\s+(type\s+)?[^'";()]*?\bfrom\s*['"](\.[^'"]+)['"]|\bimport\s+['"](\.[^'"]+)['"]/g;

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
  const graph = new Map();
  for (const file of files(resolve(root))) {
    const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const edges = new Set();
    for (const m of text.matchAll(SPECIFIER)) {
      if (m[2]) continue;
      const to = target(file, m[3] ?? m[4]);
      if (to) edges.add(to);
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
