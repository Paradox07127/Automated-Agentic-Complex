import { expect, it } from 'vitest';
import { approvalDecision, runtimeSettings } from '../../src/domain/bodies';
import { APPROVALS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';

it('an approval names the generation the user saw; its mode goes only with a dispatch card, its reason only with a deny', () => {
  const tool = APPROVALS.find((a) => a.id === A1)!;
  const { generation } = tool;
  expect(approvalDecision(tool, 'allow', 'workspace_write', '好')).toEqual({ generation, decision: 'allow' });
  expect(approvalDecision({ ...tool, approval_kind: 'dispatch' }, 'allow', 'workspace_write')).toEqual({ generation, decision: 'allow', mode: 'workspace_write' });
  expect(approvalDecision(tool, 'deny', undefined, ' 换个目录 ')).toEqual({ generation, decision: 'deny', message: '换个目录' });
});

it('runtime settings send only what changed, so an old page puts no other value back', () => {
  const current = { ...WIRE_RUNTIME, executable: '/opt/bin/codex' };
  expect(runtimeSettings(current, { max_budget_usd: 2, executable: current.executable })).toEqual({ max_budget_usd: 2 });
  expect(runtimeSettings(current, { executable: null })).toEqual({ executable: null });
});
