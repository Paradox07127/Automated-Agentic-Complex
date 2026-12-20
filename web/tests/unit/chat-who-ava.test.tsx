// Chat: a speaker's head sits only on the first of their consecutive lines; another character, or a time line, starts a new run.
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Message } from '../../src/domain';
import { MessageList } from '../../src/pages/chat/MessageList';

afterEach(cleanup);

const T = 1_700_000_000_000;
const MESSAGES: Message[] = [
  { kind: 'me', at: T, text: '你好' },
  { kind: 'ai', at: T + 1, text: '在', turn_ms: 1 },
  { kind: 'tool', at: T + 2, label: '读文件', ms: 10, summary: 'a.ts' },
  { kind: 'ai', at: T + 3, text: '读完了', turn_ms: 1 },
  { kind: 'ai', at: T + 4, text: '换我', turn_ms: 1, character_id: 'cedar' },
  { kind: 'side', at: T + 5, text: '旁路' },
  { kind: 'me', at: T + 6, text: '好' },
  { kind: 'me', at: T + 7, text: '再见' },
] as Message[];

it('groups consecutive messages under the right speaker across tool calls and character changes', () => {
  const { container } = render(
    <MessageList
      messages={MESSAGES}
      roleName="乙乙"
      roleId="si"
      names={{ cedar: '丙丙' }}
      headUrl="/head/si.png"
      now={T + 10}
      frontTitle={null}
      memsOf={() => ({ mems: [], learned: [] })}
      onFront={() => {}}
      onQueueSide={() => {}}
    />,
  );
  const replies = [...container.querySelectorAll<HTMLElement>('[data-kind="ai"] [data-head], [data-kind="side"] [data-head]')];
  expect(replies.map((h) => h.querySelector('img')?.getAttribute('src') ?? null)).toEqual(['/head/si.png', null, '/head/si.png']);
  const mine = container.querySelectorAll('[data-kind="me"] [data-head]');
  expect(mine).toHaveLength(2);
  for (const h of mine) expect(h.querySelector('img')).toBeNull();
});
