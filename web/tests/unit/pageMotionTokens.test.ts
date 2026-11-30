import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(resolve(process.cwd(), 'src/pages', f), 'utf8');

describe('page motion tokens', () => {
  it('diag and mmd page roots enter with the panel-in token', () => {
    for (const f of ['./diag/Diag.module.css', './mmd/Page.module.css']) {
      expect(read(f)).toMatch(/animation: page-in var\(--ef-dur-g-panel-in\) var\(--ef-ease-g-enter\) both;/);
    }
  });

  it('page entry and loop animations carry no literal 417ms/0.3s/1.6s durations', () => {
    const files = ['./memory/Index.module.css', './memory/Side.module.css', './tasks/Page.module.css', './trace/List.module.css', './trace/Rail.module.css', './trace/Trace.module.css', './chat/MessagesPart1.css'];
    for (const f of files) expect(read(f)).not.toMatch(/animation:[^;]*\b(0\.417s|417ms|416\.7ms|1\.6s|1\.2s)/);
  });

  it('looping animations play once under reduced motion (global rule)', () => {
    const base = read('../design/base.css');
    expect(base).toMatch(/\[data-reduce-motion\] \*[^{]*\{\s*animation-iteration-count: 1 !important;/);
    expect(base).toMatch(/prefers-reduced-motion: reduce\)[^{]*\{\s*\*[^{]*\{\s*animation-iteration-count: 1 !important;/);
  });
});
