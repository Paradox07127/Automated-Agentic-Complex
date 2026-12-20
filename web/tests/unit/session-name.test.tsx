import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionName } from '../../src/domain';
import { timelineFromDay } from '../../src/pages/overview/today';

afterEach(cleanup);

describe('session names', () => {
  it('sessionName reads a Windows path by its own separator, drive and UNC roots too', () => {
    expect(sessionName('C:\\w\\repo\\.claude\\worktrees\\ab12')).toBe('repo · 子任务');
    expect(sessionName('C:\\w\\repo')).toBe('repo');
    expect(sessionName('C:\\w\\repo\\')).toBe('repo');
    expect(sessionName('\\\\server\\share\\repo')).toBe('repo');
  });
});

describe('blacklisted windows', () => {
  it('today: the timeline never shows <hidden>', () => {
    const entries = timelineFromDay([{ id: '1', t0: 1, t1: 2, app: '<hidden>', title: '<hidden> 里的工作' }], null, [], [], 3);
    expect(entries.map((e) => e.title)).toEqual(['已排除的应用 里的工作']);
  });
});
