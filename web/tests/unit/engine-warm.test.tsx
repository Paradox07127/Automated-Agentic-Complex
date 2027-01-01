import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { Composer } from '../../src/pages/chat/Composer';
import { BubbleInput } from '../../src/surfaces/desktop/bubble/BubbleInput';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const none = () => {};
const chat = (history: boolean, more: { pilot?: string; draft?: { topic: string; text: string } } = {}) => (
  <Composer topicId="t" canAttach history={history} busy={false} kernel={null} failed={null} sending={false} onSend={async () => 'sent'} onResend={none} onDiscardFailed={none} onRecheck={none} onStop={null} {...more} />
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

it('a topic a program answers in warms no engine', async () => {
  const asked = watchWarmups('main');
  render(<QueryClientProvider client={createQueryClient()}>{chat(false, { pilot: 'AstrBot' })}</QueryClientProvider>);
  await act(async () => {});
  expect(asked()).toBe(0);
});

it('while she is hidden only what the user types warms the engine', async () => {
  const asked = watchWarmups('main');
  const { app } = window.agenticComplex!;
  const now = await app.runtime();
  vi.spyOn(app, 'onRuntime').mockImplementation((on) => (on({ ...now, visibility: { hidden: true } }), none));
  const { rerender } = render(chat(false));
  await act(async () => {});
  expect(asked()).toBe(0);
  rerender(chat(false, { draft: { topic: 't', text: '你好' } }));
  await act(async () => {});
  expect(asked()).toBe(1);
});

it('快速输入 warms the engine only once the desktop reports AI 对话 on and no program answering', async () => {
  const asked = watchWarmups('stack');
  let hear: (p: object) => void = none;
  vi.spyOn(window.agenticComplex!.desktop, 'onPresence').mockImplementation((on) => ((hear = on as typeof hear)({ pilot: 'AstrBot', answering: 'AstrBot' }), none));
  const input = (on: boolean | null) => (
    <BubbleInput open={{ id: 'reply' }} inWindow={false} attachment={null} onDrop={none} onClose={none} onEnd={none} onSent={none}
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
  expect(asked()).toBe(0);
  act(() => hear({ pilot: 'AstrBot', answering: null }));
  await act(async () => {});
  expect(asked()).toBe(1);
});
