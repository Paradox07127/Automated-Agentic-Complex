import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { setDevMode } from '../../src/shell/devMode';
import { chatBridge, mountChat, sendLive, takesLines } from './chatPage';
import { pluginsReset } from './plugins';

const SEND = `/conversations/${C1}/messages`;
/** The run's failure, then the end of its line, as agentd sends them. */
const fail = (b: ReturnType<typeof chatBridge>, code: string, detail?: string) => {
  b.emit('agent_run', { run_id: 'run-1', phase: 'failed', conversation_id: C1, work_kind: 'foreground', error: code, code, retryable: true, public_message: '-', detail });
  b.emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: code, cancelled: false });
};

describe('a failed reply says why and what to do', () => {
  it.each([true, false])('live, with the raw text of the model service only in developer mode (%s)', async (dev) => {
    setDevMode(dev);
    const b = chatBridge([takesLines()]);
    const row = await sendLive(await mountChat(), '你好', 'line-1');
    const cause = 'https://api.example/v1: 401: {"error":"Invalid API Key"}';
    fail(b, 'credentials_rejected', cause);
    expect(await within(row).findByText(/模型服务不接受当前的 API Key/)).toBeTruthy();
    expect(within(row).queryByText(cause)).toBeNull();
    const details = within(row).queryByRole('button', { name: '详情' });
    expect(details != null).toBe(dev);
    if (details) {
      fireEvent.click(details);
      expect(within(row).getByText(cause)).toBeTruthy();
    }
    fireEvent.click(within(row).getByRole('button', { name: '检查 API Key' }));
    expect(window.location.hash).toContain('item=apikey');
  });

  it('read back from the history, with the reason logged for its model; only his own words are sent again', async () => {
    const at = NOW / 1000 - 60;
    const turn = { event_id: 'e', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'failed' };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { ...turn, id: 1, turn_id: 'line-old', source: 'text', user_text: '早上好' },
      { ...turn, id: 2, turn_id: 'line-cue', source: 'proactive', user_text: '<event kind="idle"/>' },
    ] } }) };
    const record: ErrorRecordRow = { source: 'agentd', component: 'provider', message: '', detail: null, trace_id: null, req: null, count: 1, at: NOW, code: 'network', turn_id: 'line-old' };
    const errors = async () => ({ records: [record, { ...record, turn_id: 'line-cue' }, { ...record, at: NOW + 1, code: 'speech_failed' }] });
    const b = chatBridge([stored, takesLines()], (base) => ({ logs: { ...base.logs, errors } }));
    const thread = await mountChat('', '早上好');
    expect(await within(thread).findAllByText(/连不上需要的网络服务/)).toHaveLength(2);
    fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(b.of('POST', SEND)).toEqual([{ text: '早上好' }]));
  });
});

it('重试 sends a failed line once, however often it is clicked', async () => {
  const b = chatBridge([takesLines()]);
  const thread = await mountChat();
  const row = await sendLive(thread, '第一句', 'line-1');
  fail(b, 'network');
  const retry = await within(row).findByRole('button', { name: '重试' });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(within(row).queryByRole('button', { name: '重试' })).toBeNull());
  expect(b.of('POST', SEND)).toEqual([{ text: '第一句' }, { text: '第一句' }]);
});

it('a failure a repeat cannot fix offers only its next step, and 重试 once the engine was mended', async () => {
  let mended_at: number | null = null;
  const b = chatBridge([takesLines(), { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: { ...WIRE_RUNTIME, mended_at } }) }]);
  const row = await sendLive(await mountChat(), '你好', 'line-1');
  fail(b, 'quota_exhausted');
  expect(await within(row).findByRole('button', { name: '查看用量' })).toBeTruthy();
  expect(within(row).getAllByRole('button').filter((k) => k.closest('p'))).toHaveLength(1);
  // The entry is read again after every run; ready alone says nothing of the account.
  b.emit('runtime', { revision: 1 });
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(within(row).queryByRole('button', { name: '重试' })).toBeNull();
  mended_at = NOW / 1000 + 60;
  b.emit('runtime', { revision: 2 });
  fireEvent.click(await within(row).findByRole('button', { name: '重试' }));
  await waitFor(() => expect(b.of('POST', SEND)).toHaveLength(2));
});

describe('a reply cut off by the background service does not hang', () => {
  it.each(['stopped', 'restarted'])('%s: it ends with why and 重试', async (how) => {
    const pushes: Array<(s: RuntimeSnapshot) => void> = [];
    const b = chatBridge([takesLines()], (base) => ({ app: { ...base.app, onRuntime: (cb) => (pushes.push(cb), () => {}) } }));
    const row = await sendLive(await mountChat(), '你好', 'line-1');
    b.emit('line', { line_id: 'line-1', text_delta: '半截回复', conversation_id: C1 });
    if (how === 'restarted') b.emit('reset', {});
    else {
      const snap = await window.agenticComplex!.app.runtime();
      const agentd = { ...snap.processes.agentd, state: 'backoff' as const, pid: null, backoff: 8, code: 'agentd_exit' };
      act(() => pushes.forEach((cb) => cb({ ...snap, processes: { ...snap.processes, agentd } })));
    }
    expect(await within(row).findByText(/后台服务已(停止|重启)，本轮回复未完成/)).toBeTruthy();
    expect(within(row).getByRole('button', { name: '重试' })).toBeTruthy();
  });
});

it('a reply that ends with no words says the model returned nothing', async () => {
  // No run in the foreground, which would make the reply a side answer.
  pluginsReset();
  const b = chatBridge([takesLines()]);
  const row = await sendLive(await mountChat(), '你好', 'line-1');
  b.emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, error: null, cancelled: false });
  expect(await within(row).findByText(/模型这次没有返回任何内容/)).toBeTruthy();
});
