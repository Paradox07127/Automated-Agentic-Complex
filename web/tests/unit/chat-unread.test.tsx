import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from '../../src/data/queryClient';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation } from '../../src/domain';
import { ConvList, type ConvListProps } from '../../src/pages/chat/ConvList';

const noop = () => {};
const NOW = 1_700_000_000_000;

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const conv = (id: string, turns: number, over: Partial<Conversation> = {}): Conversation => ({
  id, character_id: 'x', title: id, group: '今天', updated_at: NOW, created_at: NOW, revision: 1, pinned: false, active: false, turn_count: turns, pilot: null, preview: '', archived: false, ...over,
});

const client = createQueryClient();
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

/** Her list: `live` unarchived, `arch` archived, `selected` the open topic. */
const props = (who: string, live: Conversation[], arch: Conversation[] = [], selected: string | null = live[0]?.id ?? null): ConvListProps => ({
  who,
  contact: { id: who, name: who },
  conversations: live,
  archived: arch,
  selected,
  onTurn: () => {},
  busy: false,
  now: NOW,
  onSelect: noop,
  onNew: noop,
  manageItems: () => [],
  renaming: null,
  onRenaming: noop,
  onRename: noop,
  onDelete: noop,
});

const unread = (who: string) => document.querySelector(`[data-contact="${who}"] [data-unread]`)?.getAttribute('data-unread') ?? null;

describe('the unread count on the contact line', () => {
  it('never counts her replies in the topic the user has open, nor in one they opened and left this visit', () => {
    const { rerender } = render(<ConvList {...props('A', [conv('a', 10), conv('b', 1)])} />, { wrapper });
    rerender(<ConvList {...props('C', [conv('c', 1)])} />);
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 1)])} />);
    rerender(<ConvList {...props('A', [conv('a', 11), conv('b', 1)])} />);
    expect(unread('A')).toBeNull();
    // A new topic: she answers in it, then the user opens another one.
    rerender(<ConvList {...props('A', [conv('n', 0), conv('a', 11), conv('b', 1)])} />);
    rerender(<ConvList {...props('A', [conv('n', 1), conv('a', 11), conv('b', 1)])} />);
    rerender(<ConvList {...props('A', [conv('n', 1), conv('a', 11), conv('b', 1)], [], 'a')} />);
    expect(unread('A')).toBeNull();
    // A turn in another topic is unread.
    rerender(<ConvList {...props('A', [conv('n', 1), conv('a', 11), conv('b', 2)], [], 'a')} />);
    expect(unread('A')).toBe('1');
  });
});
