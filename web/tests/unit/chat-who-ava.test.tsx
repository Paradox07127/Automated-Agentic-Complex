// Chat: a speaker's head sits only on the first of their consecutive lines; another character, or a time line, starts a new run.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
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

const list = (headUrl?: string) =>
  render(
    <MessageList
      messages={MESSAGES}
      roleName="乙乙"
      roleId="si"
      names={{ cedar: '丙丙' }}
      {...(headUrl ? { headUrl } : {})}
      now={T + 10}
      frontTitle={null}
      memsOf={() => ({ mems: [], learned: [] })}
      onFront={() => {}}
      onQueueSide={() => {}}
    />,
  ).container;

/** Each head of her side, by what it shows: its picture's src, else '' for the grey square. */
const heads = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('[data-kind="ai"] [data-head], [data-kind="side"] [data-head]')].map((h) => h.querySelector('img')?.getAttribute('src') ?? h.textContent);

describe('chat speaker heads', () => {
  it('heads only the first of her consecutive lines; a tool row does not break the run, another character does', () => {
    expect(heads(list())).toEqual(['', '', '']);
  });

  it('shows her head picture on her lines and a grey square on another speaker’s', () => {
    expect(heads(list('/head/si.png'))).toEqual(['/head/si.png', '', '/head/si.png']);
  });

  it('draws every line as the shared bubble: hers and side answers hers, the user\'s his own', () => {
    const c = list('/head/si.png');
    const kinds = [...c.querySelectorAll<HTMLElement>('[data-g="cell"]')].map((row) => `${row.dataset.kind}:${row.querySelector<HTMLElement>('[data-stub="Bubble"]')?.dataset.kind}`);
    expect(kinds).toEqual(['me:me', 'ai:her', 'ai:her', 'ai:her', 'side:her', 'me:me', 'me:me']);
  });

  it('gives the user lines the plain figure, never a name or a picture', () => {
    const c = list('/head/si.png');
    const mine = [...c.querySelectorAll<HTMLElement>('[data-kind="me"] [data-head]')];
    expect(mine).toHaveLength(2);
    for (const h of mine) {
      expect(h.querySelector('img')).toBeNull();
      expect(h.textContent).toBe('');
    }
  });
});
