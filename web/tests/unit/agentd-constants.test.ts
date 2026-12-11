// agentd limits and kind sets the web copies, read from agent/agentd/daemon/constants.py so a change there fails here.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_TEXT } from '../../src/pages/chat/Composer';
import { CLEARABLE } from '../../src/pages/observe/data';

const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../agent/agentd/daemon/constants.py'), 'utf8');

/** The right-hand side of a top-level `NAME = …` line. */
function value(name: string): string {
  const m = src.match(new RegExp(`^${name} = (.+?)(?:\\s+#.*)?$`, 'm'));
  if (!m?.[1]) throw new Error(`constants.py has no ${name}`);
  return m[1];
}

describe('agentd daemon/constants.py', () => {
  it('CLEARABLE is the set the pipeline page offers to clear (and the mock accepts)', () => {
    const tuple = value('CLEARABLE');
    expect(tuple).toMatch(/^\(\s*"[^"]+"(\s*,\s*"[^"]+")*\s*,?\s*\)$/);
    const kinds = [...tuple.matchAll(/"([^"]+)"/g)].map((k) => k[1]);
    expect([...CLEARABLE].sort()).toEqual(kinds.sort());
  });

  it('MAX_MESSAGE is the composer limit', () => {
    expect(Number(value('MAX_MESSAGE').replaceAll('_', ''))).toBe(MAX_TEXT);
  });
});
