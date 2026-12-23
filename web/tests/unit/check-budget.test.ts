// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { areaOf, budgetFor, judge } from '../../scripts/check-budget.mjs';

describe('check-budget', () => {
  it('puts each file in its area and leaves generated files out', () => {
    expect(areaOf('web/src/pages/chat/Chat.tsx')).toBe('src/pages');
    expect(areaOf('web/src/main.tsx')).toBe('src');
    expect(areaOf('web/src/pages/chat/Chat.module.css')).toBe('styles');
    expect(areaOf('web/src/ui/Btn.demos.tsx')).toBe('demos and fakes');
    expect(areaOf('web/src/mock/chat.ts')).toBe('demos and fakes');
    expect(areaOf('web/tests/fixtures/catalog/Catalog.module.css')).toBe('tests');
    expect(areaOf('protocol/i18n/en/common.json')).toBe('texts');
    expect(areaOf('web/scripts/check-budget.mjs')).toBe('scripts and config');
    expect(areaOf('web/src/bridge/agentd-routes.generated.ts')).toBeNull();
    expect(areaOf('web/src/design/tokens.css')).toBeNull();
    expect(areaOf('protocol/i18n/resources.d.ts')).toBeNull();
    expect(areaOf('web/package-lock.json')).toBeNull();
  });

  it('gives 2 % headroom, fails over budget or with no budget, and notes an area more than 5 % under that a new budget would lower', () => {
    expect(budgetFor(1000)).toBe(1020);
    expect(budgetFor(6)).toBe(7);
    const r = judge(
      { 'src/ui': 1021, 'src/pages': 1020, styles: 968, tests: 950, 'src/new': 3, 'src/locales': 6 },
      { 'src/ui': 1020, 'src/pages': 1020, styles: 1020, tests: 1000, 'src/locales': 7 },
    );
    expect(r.over).toEqual([
      { area: 'src/new', count: 3, budget: 0 },
      { area: 'src/ui', count: 1021, budget: 1020 },
    ]);
    expect(r.low).toEqual([{ area: 'styles', count: 968, budget: 1020 }]);
  });
});
