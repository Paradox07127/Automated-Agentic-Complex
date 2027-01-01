import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SettingsSnapshot } from '../../src/bridge';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { SAVED_QUERY } from '../../src/data/settings';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { chatBridge, mountChat, sendLive, takesLines } from './chatPage';
import { pluginsReset } from './plugins';

const SEND = `/conversations/${C1}/messages`;
/** The run's failure, then the end of its line, as agentd sends them. */
const fail = (b: ReturnType<typeof chatBridge>, code: string, detail?: string) => {
  b.emit('agent_run', { run_id: 'run-1', phase: 'failed', conversation_id: C1, work_kind: 'foreground', error: code, code, detail });
  b.emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: code, cancelled: false });
};

describe('a failed reply says why and what to do', () => {
  it('live, with the text of the model service behind 详情', async () => {
    const b = chatBridge([takesLines()]);
    const row = await sendLive(await mountChat(), '你好', 'line-1');
    const cause = 'https://api.example/v1: 401: {"error":"Invalid API Key"}';
    fail(b, 'credentials_rejected', cause);
    expect(await within(row).findByText(/模型服务不接受当前的 API Key/)).toBeTruthy();
    expect(within(row).queryByText(cause)).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    expect(within(row).getByText(cause)).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: '检查 API Key' }));
    expect(window.location.hash).toContain('item=apikey');
  });

  it('before the line ends, with no empty bubble', async () => {
    const b = chatBridge([takesLines()]);
    const row = await sendLive(await mountChat(), '你好', 'line-1');
    b.emit('agent_run', { run_id: 'run-1', phase: 'failed', conversation_id: C1, work_kind: 'foreground', error: 'network', code: 'network' });
    expect(await within(row).findByText(/连不上需要的网络服务/)).toBeTruthy();
    expect(within(row).getByRole('button', { name: '重试' })).toBeTruthy();
    expect(row.querySelectorAll('[data-g="cell"]')).toHaveLength(1);
  });

  it('a side answer with no words says so', async () => {
    const b = chatBridge([takesLines(true)]);
    const row = await sendLive(await mountChat(), '你好', 'line-1');
    b.emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: null, cancelled: false });
    expect(await within(row).findByText(/这次没有回答/)).toBeTruthy();
  });

  it('shows a stored failure and retries only the user’s words, once until cancelled', async () => {
    const at = NOW / 1000 - 60;
    const turn = { event_id: 'e', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'failed', failure: { code: 'network', detail: 'ECONNRESET' } };
    const turns = [
      { ...turn, id: 1, turn_id: 'line-old', source: 'text', user_text: '早上好' },
      { ...turn, id: 2, turn_id: 'line-cue', source: 'proactive', user_text: '<event kind="idle"/>' },
    ];
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [...turns] } }) };
    const b = chatBridge([stored, takesLines()], (base) => ({ logs: { ...base.logs, errors: async () => ({ records: [] }) } }));
    const thread = await mountChat('', '早上好');
    expect(await within(thread).findAllByText(/连不上需要的网络服务/)).toHaveLength(2);
    fireEvent.click(within(thread).getAllByRole('button', { name: '详情' })[0]!);
    expect(within(thread).getByText('ECONNRESET')).toBeTruthy();
    const retry = within(thread).getByRole('button', { name: '重试' });
    await act(async () => { retry.click(); retry.click(); });
    expect(within(thread).getByText(/正在写回复/)).toBeTruthy();
    fireEvent.click(retry);
    expect(b.of('POST', SEND)).toEqual([{ text: '早上好' }]);
    turns.push({ ...turns[0]!, id: 3, turn_id: 'line-1', state: 'cancelled' });
    await act(async () => b.emit('line', { line_id: 'line-1', final: true, cancelled: true, conversation_id: C1 }));
    fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
    expect(b.of('POST', SEND)).toEqual([{ text: '早上好' }, { text: '早上好' }]);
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

it('a stopped, failed or waiting reply without words still offers the undo of what she changed, live and stored', async () => {
  const at = NOW / 1000 - 60;
  const undo = { guide_actions: [{ kind: 'undo_settings', label: '撤销', changes: { mute: false } }] };
  const turn = { event_id: 'e', character_id: 'aster', persona_revision: null, source: 'text', started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', ...undo };
  const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns:
    ['cancelled', 'failed', 'completed'].map((state, i) => ({ ...turn, id: i + 1, turn_id: `line-${state}`, user_text: `第${i}句`, state })),
  } }) };
  const b = chatBridge([stored, takesLines()]);
  const thread = await mountChat('', '第2句');
  expect(await within(thread).findAllByRole('button', { name: /撤销/ })).toHaveLength(3);
  const row = await sendLive(thread, '静音', 'line-1');
  b.emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, error: null, cancelled: true, ...undo });
  expect(await within(row).findByRole('button', { name: /撤销/ })).toBeTruthy();
});

it('the sticker she sent stands under its words, live and stored; a fan-made one only while they are on', async () => {
  const at = NOW / 1000 - 60;
  const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
    { id: 1, turn_id: 'line-0', user_text: '早', event_id: 'e', character_id: 'si', persona_revision: null, source: 'text', started_at: at, ended_at: at + 2, conversation_id: C1, reply: '早。', state: 'completed', sticker: 'hi' },
  ] } }) };
  const b = chatBridge([stored, takesLines()], (base) => ({
    character: { ...base.character, list: async () => (await base.character.list()).map((c) => ({ ...c, stickers: { hi: { src: `/${c.id}/hi.webp`, fan: true } } })) },
  }));
  const client = createQueryClient();
  const thread = await mountChat('', '早', client);
  const pictures = () => within(thread).queryAllByRole('img', { name: /的表情/ }).map((i) => i.getAttribute('src'));
  await waitFor(() => expect(pictures()).toEqual(['/si/hi.webp']));
  await sendLive(thread, '谢谢', 'line-1');
  b.emit('line', { line_id: 'line-1', text_delta: '不客气。', final: true, conversation_id: C1, error: null, cancelled: false, sticker: 'hi' });
  await waitFor(() => expect(pictures()).toHaveLength(2));
  act(() => client.setQueryData<SettingsSnapshot>(SAVED_QUERY.queryKey, (s) => s && { ...s, saved: { ...s.saved, 'beh.fanStickers': false } }));
  await waitFor(() => expect(pictures()).toEqual([]));
});

it('the sticker of a side answer shows while it is live', async () => {
  const b = chatBridge([takesLines(true)], (base) => ({
    character: { ...base.character, list: async () => (await base.character.list()).map((c) => ({ ...c, stickers: { hi: { src: '/hi.webp', fan: false } } })) },
  }));
  const row = await sendLive(await mountChat(), '谢谢', 'line-1');
  b.emit('line', { line_id: 'line-1', text_delta: '不客气。', final: true, conversation_id: C1, error: null, cancelled: false, sticker: 'hi' });
  expect(await within(row).findByRole('img', { name: /的表情/ })).toBeTruthy();
});

it('an undo pressed once stays used up after leaving the page and coming back', async () => {
  const at = NOW / 1000 - 60;
  let done = false;
  const b = chatBridge([
    { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { id: 1, turn_id: 'line-1', user_text: '静音', event_id: 'e', character_id: 'aster', persona_revision: null, source: 'text', started_at: at, ended_at: at + 2, conversation_id: C1, reply: '好了', state: 'completed',
        guide_actions: [{ kind: 'undo_settings', label: '撤销', changes: { mute: false }, ...(done && { done }) }] },
    ] } }) },
    { method: 'POST', path: '/settings/undo', handler: () => ((done = true), { status: 204, body: null }) },
  ]);
  const client = createQueryClient();
  const undo = async () => within(await mountChat('', '静音', client)).findByRole<HTMLButtonElement>('button', { name: /撤销/ });
  const off = (k: HTMLButtonElement) => k.disabled || k.getAttribute('aria-disabled') === 'true';
  const key = await undo();
  expect(off(key)).toBe(false);
  await act(async () => fireEvent.click(key));
  await waitFor(() => expect(off(key)).toBe(true));
  expect(b.of('POST', '/settings/undo')).toEqual([{ turn_id: 'line-1' }]);
  cleanup();
  // Already the first picture, from what the page kept.
  expect(off(await undo())).toBe(true);
});

it('reads many replies with no words in few requests, each short enough for the shell', async () => {
  const at = NOW / 1000 - 60, ids = Array.from({ length: 100 }, (_, i) => `line-${String(i).padStart(31, '0')}`);
  const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: ids.map((turn_id, i) => (
    { event_id: 'e', character_id: 'aster', persona_revision: null, source: 'text', started_at: at, ended_at: at + 2, conversation_id: C1, state: 'completed', id: i + 1, turn_id, user_text: turn_id, reply: '' })) } }) };
  const traces: MockRoute = { method: 'GET', path: '/trace/turns', handler: ({ query }) => ({ status: 200, body: { turns: query.getAll('turn_id').map((turn_id) => ({ turn_id, turn_state: 'completed' })) } }) };
  const b = chatBridge([stored, traces]);
  await mountChat('', ids[99]!);
  const paths = () => b.calls.map((c) => c.path).filter((p) => p.startsWith('/trace/turns'));
  await waitFor(() => expect(new Set(paths().flatMap((p) => new URLSearchParams(p.split('?')[1]).getAll('turn_id'))).size).toBe(100));
  expect(paths().length).toBe(3);
  expect(Math.max(...paths().map((p) => p.length))).toBeLessThan(2048);
});

it('a stored reply with no words shows only once its trace settled as completed, not while it asks the user', async () => {
  const at = NOW / 1000 - 60;
  const turn = { event_id: 'e', character_id: 'aster', persona_revision: null, source: 'text', started_at: at, ended_at: at + 2, conversation_id: C1, state: 'completed' };
  const states: Record<string, string> = { 'line-empty': 'completed', 'line-asks': 'waiting_user' };
  const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
    { ...turn, id: 1, turn_id: 'line-empty', user_text: '第一句', reply: '' },
    { ...turn, id: 2, turn_id: 'line-asks', user_text: '第二句', reply: '' },
  ] } }) };
  const traces: MockRoute = { method: 'GET', path: '/trace/turns', handler: ({ query }) => ({ status: 200, body: {
    turns: Object.entries(states).filter(([id]) => query.getAll('turn_id').includes(id)).map(([turn_id, turn_state]) => ({ turn_id, turn_state })),
  } }) };
  const b = chatBridge([stored, traces]);
  const thread = await mountChat('', '第二句');
  await waitFor(() => expect(within(thread).getAllByText(/模型这次没有返回任何内容/)).toHaveLength(1));
  // One read however many there are: agentd drops connections past its limit.
  expect(b.calls.filter((c) => c.path.startsWith('/trace/turns'))).toHaveLength(1);
  states['line-asks'] = 'completed';
  b.emit('line', { line_id: 'line-asks', text_delta: '', final: true, conversation_id: C1 });
  await waitFor(() => expect(within(thread).getAllByText(/模型这次没有返回任何内容/)).toHaveLength(2));
});
