import { describe, expect, it } from 'vitest';
import { digestOf } from '../../src/pages/pipeline/data';
import { obsReason } from '../../src/pages/pipeline/labels';
import { interpState, lineWord, type StationState } from '../../src/pages/pipeline/model';

describe('station states', () => {
  it('理解 is in progress while its newest run runs, and not 空闲 after an interrupted one', () => {
    const run = (outcome: string) => [{ at: 0, outcome, error: null }];
    expect(interpState(run('running')).phase).toBe('run');
    expect(interpState(run('interrupted')).phase).toBe('fail');
    expect(interpState(run('completed')).phase).toBe('idle');
  });

  it('a failed 理解 run says its reason in words, and a reason it does not know as the run’s result, never the code', () => {
    const failed = (error: string) => interpState([{ at: 0, outcome: 'failed', error }]).why;
    expect(failed('model_timeout')).toBe('模型响应超时');
    expect(failed('TimeoutError')).toBe('失败');
  });

  it('names the reasons agentd settles a blocked observation with', () => {
    for (const reason of ['observation_not_permitted', 'ax_unavailable', 'ax_empty']) expect(obsReason(reason), reason).toBeTruthy();
  });

  it('the line is not 全线正常 while a station could not be read', () => {
    const idle: StationState = { phase: 'idle', why: null };
    expect(lineWord({ obs: idle, interp: { phase: 'unread', why: null }, mem: idle, store: idle })?.phase).not.toBe('ok');
  });
});

describe('what a run wrote', () => {
  it('reads each change from its receipt; an unchanged or rejected proposal wrote nothing', () => {
    const run = { run_id: 'r', backend: 'codex', model: 'm', started_at: 0, finished_at: 1, state: 'committed', prompt_version: 'memory_extract-v2', redacted_reason: null, events: [] };
    const proposals = [
      { proposal: { operation: 'add', text: '已经记得的' }, receipt: { outcome: 'unchanged', fact_id: 'f1' } },
      { proposal: { operation: 'add', text: '新的' }, receipt: { outcome: 'stored', fact_id: 'f2' } },
      { proposal: { operation: 'add', text: '待定的' }, receipt: { outcome: 'candidate', fact_id: 'f3' } },
      { proposal: { operation: 'correct', text: '改后', target_quote: '改前' }, receipt: { outcome: 'corrected', fact_id: 'f4' } },
      { proposal: { operation: 'forget', target_quote: '忘掉的' }, receipt: { outcome: 'forgotten', fact_id: 'f5' } },
      { proposal: { operation: 'add', text: '被拒的' }, receipt: { outcome: 'rejected', error: { code: 'x' } } },
    ];
    expect(digestOf({ ...run, detail: { user_input: '', request: '', request_truncated: false, proposals } }).changes).toEqual([
      { op: 'add', text: '新的', cand: false },
      { op: 'add', text: '待定的', cand: true },
      { op: 'upd', text: '改后', was: '改前', cand: false },
      { op: 'del', text: '忘掉的', cand: false },
    ]);
  });
});
