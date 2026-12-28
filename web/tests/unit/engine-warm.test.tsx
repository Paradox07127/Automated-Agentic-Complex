import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { Composer } from '../../src/pages/chat/Composer';
import { BubbleInput } from '../../src/surfaces/desktop/bubble/BubbleInput';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const none = () => {};
const chat = (history: boolean) => (
  <Composer topicId="t" canAttach history={history} busy={false} kernel={null} failed={null} sending={false} onSend={async () => 'sent'} onResend={none} onDiscardFailed={none} onRecheck={none} onStop={null} />
);

function watchWarmups(surface: 'main' | 'stack') {
  let asked = 0;
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface, still: true, routes: [
    { method: 'POST', path: '/chat/prewarm', handler: () => (asked++, { status: 200, body: { ready: true } }) },
  ] });
  return () => asked;
}

it.each([true, false])('opening a topic warms the engine only for a writable chat (history=%s)', async (history) => {
  const asked = watchWarmups('main');
  render(chat(history));
  await act(async () => {});
  expect(asked()).toBe(history ? 0 : 1);
});

it('快速输入 waits for the desktop to report AI 对话 on before it warms the engine', async () => {
  const asked = watchWarmups('stack');
  const input = (on: boolean | null) => (
    <BubbleInput open={{ id: 'reply' }} inWindow={false} engine="claude_code" attachment={null} onDrop={none} onClose={none} onEnd={none} onSent={none} onNote={none}
      state={on === null ? null : { character: null, pips: { voice: 'off' }, plugins: on ? ['light_ai'] : [] }} />
  );
  const { rerender } = render(input(null));
  await act(async () => {});
  expect(asked()).toBe(0);
  rerender(input(false));
  await act(async () => {});
  expect(asked()).toBe(0);
  rerender(input(true));
  await act(async () => {});
  expect(asked()).toBe(1);
});
