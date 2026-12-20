import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionName } from '../../src/domain';

afterEach(cleanup);

describe('session names', () => {
  it('sessionName reads a Windows path by its own separator, drive and UNC roots too', () => {
    expect(sessionName('C:\\w\\repo\\.claude\\worktrees\\ab12')).toBe('repo · 子任务');
    expect(sessionName('C:\\w\\repo')).toBe('repo');
    expect(sessionName('C:\\w\\repo\\')).toBe('repo');
    expect(sessionName('\\\\server\\share\\repo')).toBe('repo');
  });
});
