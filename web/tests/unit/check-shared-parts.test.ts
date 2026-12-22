import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../../scripts/check-shared-parts.mjs';

describe('check-shared-parts', () => {
  it('leaves a drawn part on the exception list out of the count', () => {
    const root = mkdtempSync(join(tmpdir(), 'check-parts-'));
    try {
      mkdirSync(join(root, 'src/pages/x'), { recursive: true });
      writeFileSync(join(root, 'src/pages/x/A.module.css'), '.tag {\n  padding: 0 4px;\n  background: red;\n}\n\n.chip {\n  padding: 0 4px;\n  background: blue;\n}\n');
      const r = run(join(root, 'src'), [{ file: 'src/pages/x/A.module.css', selector: '.tag', reason: 'no red tag in src/ui' }]);
      expect(r.drawn.map((x) => x.selector)).toEqual(['.chip']);
      expect(r.excepted.map((x) => x.selector)).toEqual(['.tag']);
      expect(r.summary.byClass[3]).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
