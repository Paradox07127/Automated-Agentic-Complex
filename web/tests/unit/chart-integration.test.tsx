import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { navRoute } from '../../src/shell/nav';
import { T1 } from '../../src/mock/fixtures/ids';

afterEach(cleanup);

describe('navRoute', () => {
  it('derives the landing from the selection and keeps view flags', () => {
    window.location.hash = '#/overview?still=1&theme=light&tab=x';
    expect(navRoute({ page: 'overview', sel: T1 })).toBe(`/overview?sel=${encodeURIComponent(T1)}&focus=${encodeURIComponent(`task-${T1}`)}&theme=light&still=1`);
    expect(navRoute({ page: 'settings', group: 'perm', item: 'automation' })).toContain('focus=set-automation');
    expect(navRoute({ page: 'diag', item: 'usage' })).toContain('focus=diag-usage');
    // A plain page jump has no landing, so nothing is highlighted.
    expect(navRoute({ page: 'chat' })).toBe('/chat?theme=light&still=1');
  });
});
