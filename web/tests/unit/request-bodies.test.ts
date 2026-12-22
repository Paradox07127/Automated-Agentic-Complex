import { describe, expect, it } from 'vitest';
import { fromCharacterState } from '../../src/domain/adapt';
import { approvalDecision, characterStateReset, runtimeSettings } from '../../src/domain/bodies';
import { APPROVALS, WIRE_CHARACTER_STATE, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';

const one = <T>(list: readonly T[], pred: (x: T) => boolean): T => {
  const x = list.find(pred);
  if (!x) throw new Error('fixture missing');
  return x;
};

describe('decision bodies carry the concurrency fields', () => {
  it('approval: generation and decision; mode only on a dispatch card; a reason only with a deny that has one', () => {
    const tool = one(APPROVALS, (a) => a.id === A1);
    expect(approvalDecision(tool, 'deny')).toEqual({ generation: tool.generation, decision: 'deny' });
    expect(approvalDecision(tool, 'allow', 'workspace_write')).toEqual({ generation: tool.generation, decision: 'allow' });
    const dispatch = { ...tool, approval_kind: 'dispatch' as const };
    expect(approvalDecision(dispatch, 'allow', 'workspace_write')).toEqual({ generation: tool.generation, decision: 'allow', mode: 'workspace_write' });
    expect(approvalDecision(tool, 'deny', undefined, ' 换个目录 ')).toEqual({ generation: tool.generation, decision: 'deny', message: '换个目录' });
    expect(approvalDecision(tool, 'deny', undefined, '  ')).toEqual({ generation: tool.generation, decision: 'deny' });
    expect(approvalDecision(tool, 'allow', undefined, '好')).toEqual({ generation: tool.generation, decision: 'allow' });
  });

  it('approval: the reason rides only with a deny that has one', () => {
    const tool = one(APPROVALS, (a) => a.id === A1);
    expect(approvalDecision(tool, 'deny', undefined, ' 换个目录 ')).toEqual({ generation: tool.generation, decision: 'deny', message: '换个目录' });
    expect(approvalDecision(tool, 'deny', undefined, '  ')).toEqual({ generation: tool.generation, decision: 'deny' });
    expect(approvalDecision(tool, 'allow', undefined, '好')).toEqual({ generation: tool.generation, decision: 'allow' });
    expect(approvalDecision(tool, 'allow_session', undefined, '好')).toEqual({ generation: tool.generation, decision: 'allow_session' });
  });

  it('character state reset names the character it read', () => {
    const state = fromCharacterState(WIRE_CHARACTER_STATE);
    expect(characterStateReset(state)).toEqual({ character_id: state.character_id });
    expect(() => characterStateReset({ ...state, character_id: null })).toThrow(RangeError);
  });
});

describe('runtime settings body', () => {
  it('sends only changed settings without replaying an existing executable or stale configuration', () => {
    const current = { ...WIRE_RUNTIME, executable: '/opt/bin/codex' };
    expect(runtimeSettings(current, { backend: 'pi' })).toEqual({ backend: 'pi' });
    expect(runtimeSettings(current, { scope_id: 'scope-new', max_budget_usd: 2, history_retention: '7d' }))
      .toEqual({ scope_id: 'scope-new', max_budget_usd: 2, history_retention: '7d' });
    expect(runtimeSettings(current, { executable: current.executable })).toEqual({});
    expect(runtimeSettings(current, { executable: null })).toEqual({ executable: null });
  });
});
