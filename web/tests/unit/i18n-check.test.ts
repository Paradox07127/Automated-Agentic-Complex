// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cjkLiterals, tableFaults } from '../../scripts/i18n.mjs';

describe('i18n placeholder check', () => {
  it('lets {{ta}} stand in zh-Hans alone, the pronoun en and ja write out', () => {
    expect(tableFaults('t.json', { 'zh-Hans': { k: '{{ta}}会朗读回复' }, en: { k: 'She reads replies aloud' }, ja: { k: '返信を読み上げます' } })).toEqual([]);
  });

  it('still asks every other placeholder of every language', () => {
    expect(tableFaults('t.json', { 'zh-Hans': { k: '{{ta}}和 {{name}}' }, en: { k: 'with' } })).toEqual(['en/t.json k has {{}}, zh-Hans has {{name}}']);
    expect(tableFaults('t.json', { 'zh-Hans': { k: '回复' }, en: { k: '{{ta}} replies' } })).toEqual(['en/t.json k has {{ta}}, zh-Hans has {{}}']);
  });
});

describe('i18n check of the source', () => {
  it('reads strings, template pieces and JSX text, not comments or regex literals', () => {
    const code = [
      '// 注释',
      "const a = '已批准'; /* 注释 */",
      'const b = `${a}：回执`;',
      'const c = /允许/.test(a);',
      'export const d = <b title="标题">好</b>;',
    ].join('\n');
    expect(cjkLiterals('x.tsx', code)).toEqual([[2, '已批准'], [3, '：回执'], [5, '标题'], [5, '好']]);
  });

  it('reads a literal that writes its Chinese or Japanese as Unicode escapes only', () => {
    expect(cjkLiterals('a.ts', 'const label = "\\u4e2d";')).toEqual([[1, '中']]);
    expect(cjkLiterals('a.ts', 'const label = `\\u{65e5}`;')).toEqual([[1, '日']]);
  });
});
