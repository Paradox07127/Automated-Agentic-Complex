import { describe, expect, it } from 'vitest';
import { digestOf } from '../../src/pages/pipeline/data';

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
