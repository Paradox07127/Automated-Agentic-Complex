// A stored failed reply gives the reason of its turn's model failure, not the speech error written after it.
import { describe, expect, it } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import { codeText } from '../../src/domain/errorText';
import { storedFailure } from '../../src/domain/replyFailure';

const record: ErrorRecordRow = {
  source: 'agentd', at: 0, component: 'chat', code: 'network', message: '', detail: null,
  turn_id: 't1', trace_id: null, req: null, count: 1,
};

describe('storedFailure', () => {
  it('keeps the model failure when her speech of the turn failed later', () => {
    const records = [
      { ...record, code: 'quota_exhausted', at: 1, detail: 'limit reached' },
      { ...record, code: 'speech_failed', at: 2, detail: 'voice down' },
    ];
    expect(storedFailure(records, 't1')).toEqual({ reason: codeText('quota_exhausted'), code: 'quota_exhausted', detail: 'limit reached' });
  });

  it('gives no reason when the turn has only a speech failure', () => {
    expect(storedFailure([{ ...record, code: 'speech_failed', at: 2 }], 't1')).toBeNull();
  });
});
