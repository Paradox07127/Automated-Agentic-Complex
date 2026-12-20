// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { tableFaults } from '../../scripts/i18n.mjs';

describe('i18n placeholder check', () => {
  it('lets {{ta}} stand in zh-Hans alone, the pronoun en and ja write out', () => {
    expect(tableFaults('t.json', { 'zh-Hans': { k: '{{ta}}会朗读回复' }, en: { k: 'She reads replies aloud' }, ja: { k: '返信を読み上げます' } })).toEqual([]);
  });

  it('still asks every other placeholder of every language', () => {
    expect(tableFaults('t.json', { 'zh-Hans': { k: '{{ta}}和 {{name}}' }, en: { k: 'with' } })).toEqual(['en/t.json k has {{}}, zh-Hans has {{name}}']);
    expect(tableFaults('t.json', { 'zh-Hans': { k: '回复' }, en: { k: '{{ta}} replies' } })).toEqual(['en/t.json k has {{ta}}, zh-Hans has {{}}']);
  });
});
