import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../../src');
// Endpoints with one reader and one query key in src/data/; a page reads them through that module.
const OWNED = /\bget(?:<[^>]*>)?\(\s*['"`]\/(?:diag\/state|blacklist|episodes|memory)(?:['"`?]|\$\{)/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
}

// agentd's connection state is cached under one key: a query function that returns agentd.connection() (within 200
// characters of `queryFn:`) is a second cache. A loader may still read it with `await` for its own answer.
const CACHED_CONNECTION = /\bqueryFn\s*:[\s\S]{0,200}?(?:=>|\breturn)\s*(?:await\s+)?[\w.()]*\bagentd\.connection\(/g;

export function strayConnectionCaches(sources: Array<[string, string]>): string[] {
  return sources.flatMap(([path, text]) => path === 'data/agentdConnection.ts' ? []
    : [...text.matchAll(CACHED_CONNECTION)].map((m) => `${path}:${text.slice(0, m.index).split('\n').length}`));
}

export function strayReads(sources: Array<[string, string]>): string[] {
  return sources.flatMap(([path, text]) => path.startsWith('data/') || path.startsWith('mock/') ? []
    : text.split('\n').flatMap((line, i) => OWNED.test(line) ? [`${path}:${i + 1}`] : []));
}

describe('data readers', () => {
  it('reads /diag/state, /blacklist, /episodes and /memory only in src/data', () => {
    const sources = files(SRC).map((f) => [relative(SRC, f).split('\\').join('/'), readFileSync(f, 'utf8')] as [string, string]);
    expect(strayReads(sources)).toEqual([]);
  });

  it('caches agentd.connection only in src/data/agentdConnection.ts', () => {
    const sources = files(SRC).map((f) => [relative(SRC, f).split('\\').join('/'), readFileSync(f, 'utf8')] as [string, string]);
    expect(strayConnectionCaches(sources)).toEqual([]);
    expect(strayConnectionCaches([
      ['pages/x.tsx', "useQuery({ queryKey: ['x', 'connection'], queryFn: () => getBridge().agentd.connection() });"],
      ['pages/y.ts', 'const c = await getBridge().agentd.connection();'],
      ['pages/w.ts', "useQuery({ queryKey: ['w'], queryFn: async () => {\n  const conn = await getBridge().agentd.connection();\n  return load(conn);\n} });"],
      ['pages/z.tsx', "const a = 1;\nuseQuery({\n  queryKey: ['z'],\n  queryFn: async () => {\n    return getBridge().agentd.connection();\n  },\n});"],
    ])).toEqual(['pages/x.tsx:1', 'pages/z.tsx:4']);
  });

  it('finds a page that fetches one of them itself', () => {
    expect(strayReads([
      ['pages/x/data.ts', "const d = get<WireDiagState>('/diag/state');\nget(`/episodes?date=${day}`);"],
      ['data/diag.ts', "get<WireDiagState>('/diag/state')"],
      ['pages/y.ts', "get('/memory/tasks')"],
    ])).toEqual(['pages/x/data.ts:1', 'pages/x/data.ts:2']);
  });
});
