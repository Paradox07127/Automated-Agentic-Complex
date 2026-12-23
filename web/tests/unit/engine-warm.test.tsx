import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { Composer } from '../../src/pages/chat/Composer';
import { QuickInput } from '../../src/surfaces/desktop/cmd/input/QuickInput';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const none = () => {};
const chat = (history: boolean) => (
  <Composer topicId="t" history={history} busy={false} kernel={null} failed={null} sending={false} onSend={async () => 'sent'} onResend={none} onDiscardFailed={none} onRecheck={none} onStop={null} />
);

it.each<[string, 'main' | 'stack', ReactNode, number]>([
  ['the chat page', 'main', chat(false), 1],
  ['an archived topic, which takes no line,', 'main', chat(true), 0],
  ['快速输入', 'stack', <QuickInput kind="capsule" role="她" autoFocus={false} look={false} surface="quick_input" onClose={none} onSent={none} />, 1],
])('opening %s starts her engine before anything is typed', async (_, surface, page, starts) => {
  let asked = 0;
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface, still: true, routes: [
    { method: 'POST', path: '/chat/prewarm', handler: () => (asked++, { status: 200, body: { ready: true } }) },
  ] });
  render(page);
  await act(async () => {});
  expect(asked).toBe(starts);
});
