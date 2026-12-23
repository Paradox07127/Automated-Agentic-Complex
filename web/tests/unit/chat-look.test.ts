import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { fromConversation } from '../../src/domain';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';

afterEach(() => {
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it('a message names the window to read only with 屏幕识读 on, and is not sent when that window may not be read', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const request = vi.spyOn(bridge.agentd, 'request');
  const look_window = await bridge.app.lookTarget();
  const no = () => {};
  const deps: ChatDeps = {
    conv: fromConversation(WIRE_CONVERSATIONS[0]!, NOW), character: 'si', present: 'si', askSwap: async () => true, shown: () => WIRE_CONVERSATIONS[0]!.id,
    busy: false, setFailed: no, dropFailed: no, setSending: no, setNotice: no, select: no, editTitle: no, addReply: no, settleReply: no,
    reload: { list: no, turns: no, tasks: no, present: no, runtime: async () => undefined }, push: no, failSend: false,
  };
  const { send } = createChatActions(deps);
  await send('看下这个', { look: true });
  await send('随便聊聊', { look: false });
  vi.spyOn(bridge.app, 'lookTarget').mockRejectedValue({ code: 'blocked', detail: 'blacklisted' });
  expect(await send('再看一个', { look: true })).toBe('kept');
  expect(request.mock.calls.filter(([m, p]) => m === 'POST' && p.endsWith('/messages')).map((c) => c[2])).toEqual([{ text: '看下这个', look: true, look_window }, { text: '随便聊聊' }]);
});
