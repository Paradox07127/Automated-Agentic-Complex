// 观察模型：任务推断。
import { describe, expect, it } from 'vitest';
import { taskGuessOf } from '../../src/pages/observe/data';
import { rankFromSummary } from '../../src/pages/observe/model';

describe('observe model', () => {
  it('ranks apps by minutes and keeps the server rest bucket apart', () => {
    const rank = rankFromSummary([
      { app: 'Xcode', seconds: 80 * 60 },
      { app: 'Terminal', seconds: 85 * 60 },
      { app: '其他', seconds: 22 * 60 },
    ]);
    expect(rank.order).toEqual(['Terminal', 'Xcode']);
    expect(rank.minutes).toEqual({ Terminal: 85, Xcode: 80 });
    expect(rank.rest).toBe(22);
  });

  it('shows corrected and continuously observed hypotheses with their state and expiry', () => {
    const base = { id: 'hyp-1', revision: 2, created_at: 1, task: '在修 HostLink 断线重连' };
    expect(taskGuessOf({ available: true, reason: null, hypotheses: [{ ...base, state: 'corrected', expires_at: 4000 }] })).toEqual({ id: 'hyp-1', revision: 2, task: '在修 HostLink 断线重连', expiresAt: 4_000_000 });
    const observed = { id: 'hyp-2', revision: 1, state: 'active', created_at: 1, expires_at: 4000, task: '整理周报', goal: '未知', status: 'working' };
    expect(taskGuessOf({ available: true, reason: null, hypotheses: [observed] })).toEqual({ id: 'hyp-2', revision: 1, task: '整理周报', expiresAt: 4_000_000 });
    expect(taskGuessOf({ available: true, reason: null, hypotheses: [{ ...base, state: 'rejected', expires_at: 4000 }] })).toBeNull();
  });
});
