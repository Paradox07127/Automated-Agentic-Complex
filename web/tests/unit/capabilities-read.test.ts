import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../../src');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
}

/** The keys of protocol.ts `Capabilities`. */
export function capabilityKeys(protocol: string): string[] {
  const start = protocol.indexOf('export interface Capabilities {');
  const body = protocol.slice(start, protocol.indexOf('\n}', start));
  return [...body.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]!);
}

const uncommented = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Keys no page reads as `capabilities.<key>` / `caps.<key>` or names as a quoted key (the helper bits go through a
 *  table); comments and src/bridge (declaration, generated surfaces, fake) do not count. */
export function unreadKeys(keys: string[], sources: Array<[string, string]>): string[] {
  const pages = sources.filter(([path]) => !path.startsWith('bridge/')).map(([, text]) => uncommented(text));
  return keys.filter((key) => !pages.some((text) => new RegExp(`\\b(?:capabilities|caps)\\??\\.${key}\\b|'${key}'`).test(text)));
}

describe('bridge capabilities', () => {
  it('has a page that reads each Capabilities bit', () => {
    const sources = files(SRC).map((f) => [relative(SRC, f).split('\\').join('/'), readFileSync(f, 'utf8')] as [string, string]);
    const keys = capabilityKeys(readFileSync(join(SRC, 'bridge/protocol.ts'), 'utf8'));
    expect(keys.length).toBeGreaterThan(0);
    expect(unreadKeys(keys, sources)).toEqual([]);
  });

  it('finds a bit only the bridge names', () => {
    const protocol = 'export interface Capabilities {\n  hotkeys: boolean;\n  /** x */\n  glass?: boolean;\n}\n';
    expect(capabilityKeys(protocol)).toEqual(['hotkeys', 'glass']);
    expect(unreadKeys(['hotkeys', 'glass'], [['pages/a.tsx', 'caps.hotkeys'], ['bridge/fake/index.ts', 'glass: true']])).toEqual(['glass']);
    // A same-named property or a comment is not a read.
    expect(unreadKeys(['hotkeys'], [['pages/b.tsx', 'o.hotkeys.hk_quick // caps.hotkeys\n/** capabilities.hotkeys */']])).toEqual(['hotkeys']);
    expect(unreadKeys(['helperWindowText'], [['pages/c.ts', "{ wintext: 'helperWindowText' }"]])).toEqual([]);
  });
});
