import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../../scripts/check-boundary.mjs';

describe('check-boundary', () => {
  it('finds no production import of demo code in src', () => {
    expect(run(join(process.cwd(), 'src'))).toEqual([]);
  });

  it('counts a demos.ts outside src/pages as demo code', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-boundary-'));
    try {
      mkdirSync(join(root, 'src/surfaces/panel'), { recursive: true });
      writeFileSync(join(root, 'src/surfaces/panel/demos.ts'), 'export const DEMOS = {};\n');
      writeFileSync(join(root, 'src/surfaces/panel/Slot.tsx'), "import { DEMOS } from './demos';\nexport const x = DEMOS;\n");
      expect(run(join(root, 'src'))).toEqual(['src/surfaces/panel/Slot.tsx:1  -> ./demos']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
