import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cjkHits, copyHits, oldWordHits, resourceHits, run, tsPieces } from '../../scripts/check-copy.mjs';

const texts = (src: string) => tsPieces(src).map(([, t]) => t.trim());

describe('check-copy JSX text extraction', () => {
  it('reads text that follows a child expression', () => {
    expect(texts('const a = <p>{n} 需新增 #10</p>;')).toContain('需新增 #10');
    expect(texts('const a = <p>出站 {x.label} #20 {y}</p>;')).toContain('#20');
  });

  it('lets // APPROVAL NOW through only inside an aria-hidden element', () => {
    expect(copyHits('x.tsx', 'const a = <span aria-hidden="true">APPROVAL // 02</span>;')).toEqual([]);
    expect(copyHits('x.tsx', "const a = <span className={s.slash} aria-hidden>{'//'}</span>;")).toEqual([]);
    expect(copyHits('x.tsx', 'const a = <b aria-hidden="true">{n} NOW</b>;')).toEqual([]);
    expect(copyHits('x.tsx', 'const a = <span aria-hidden="false">NOW</span>;')).toEqual(['1  [NOW]  NOW']);
    expect(copyHits('x.tsx', 'const a = <p><span aria-hidden="true">//</span> 需新增 // 2</p>;')).toEqual(['1  [需新增, //]  需新增 // 2']);
    expect(copyHits('x.tsx', 'const a = <span aria-hidden="true">需新增</span>;')).toEqual(['1  [需新增]  需新增']);
  });

  it('treats text under an aria-hidden ancestor as hidden, and text after that ancestor as visible', () => {
    expect(copyHits('x.tsx', 'const a = (\n  <div aria-hidden="true">\n    <span>APPROVAL</span>\n    <b>{n}</b> NOW\n    <i>{\'//\'}</i>\n  </div>\n);')).toEqual([]);
    expect(copyHits('x.tsx', 'const a = <i aria-hidden="true"><i>a</i><i /> NOW</i>;')).toEqual([]);
    expect(copyHits('x.tsx', 'const a = <p><i aria-hidden="true"><b>//</b></i> NOW</p>;')).toEqual(['1  [NOW]  NOW']);
  });
});

describe('check-copy old wording', () => {
  it('lists visible strings that use a replaced word, not comments', () => {
    expect(oldWordHits('x.tsx', "const a = <p>需要你批准</p>;\n// 就地输入\nconst b = '看一下';\n")).toEqual(['1  [需要你]  需要你批准', '3  [看一下]  看一下']);
  });

  it('fails the check on a replaced word', () => {
    const base = mkdtempSync(join(tmpdir(), 'check-copy-')), root = join(base, 'web');
    for (const d of ['src/pages/p', 'src/features', 'src/surfaces', 'src/ui', 'src/charts']) mkdirSync(join(root, d), { recursive: true });
    mkdirSync(join(base, 'protocol/i18n/zh-Hans'), { recursive: true });
    writeFileSync(join(root, 'src/pages/p/A.tsx'), 'export const A = () => <p>需要你回答</p>;\n');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(run(root, [])).toBe(1);
    } finally {
      vi.restoreAllMocks();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('check-copy display text', () => {
  it('checks zh-Hans tables by every rule and the others by the language-neutral ones', () => {
    expect(resourceHits('zh-Hans', { a: { b: '暂无数据' }, c: '需要你批准' })).toEqual(['a.b  [暂无]  暂无数据', 'c  [需要你]  需要你批准']);
    expect(resourceHits('en', { a: 'NOW // later', b: 'Needs you' })).toEqual(['a  [//]  NOW // later']);
  });

  it('finds Chinese and Japanese strings a migrated file shows, not comments or key caps', () => {
    expect(cjkHits('x.ts', "// 注释\nconst a = t('k');\nconst b = '保存';\nconst c = 'キャンセル';\nconst d = '右⌥';\n"))
      .toEqual(['3  [中文字面量]  保存', '4  [中文字面量]  キャンセル']);
  });
});
