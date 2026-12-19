// The unread marks on the chat page's topic rows (useUnread), summed per character.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Conversation } from '../../src/domain';
import { ConvList, type ConvListProps } from '../../src/pages/chat/ConvList';

const noop = () => {};
const NOW = 1_700_000_000_000;

const setVisible = (on: boolean) =>
  act(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (on ? 'visible' : 'hidden') });
    document.dispatchEvent(new Event('visibilitychange'));
  });

beforeEach(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const conv = (id: string, turns: number, over: Partial<Conversation> = {}): Conversation => ({
  id, character_id: 'x', title: id, group: '今天', updated_at: NOW, created_at: NOW, revision: 1, pinned: false, active: false, turn_count: turns, preview: '', archived: false, ...over,
});

/** Her list: `live` unarchived, `arch` archived, `selected` the open topic. */
const props = (who: string, live: Conversation[], arch: Conversation[] = [], selected: string | null = live[0]?.id ?? null): ConvListProps => ({
  who,
  charId: who,
  conversations: live,
  archived: arch,
  selected,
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

/** The unread marks on the rows of `who`'s list summed; null with none. */
const unread = (who: string) => {
  const list = document.querySelector(`[role="group"][aria-label="${who}的话题"]`);
  const marks = [...(list?.querySelectorAll('[data-topic] [data-unread]') ?? [])].map((m) => Number(m.getAttribute('data-unread')));
  return marks.length ? String(marks.reduce((n, x) => n + x, 0)) : null;
};

describe('the unread marks on her topic rows', () => {
  it('saves nothing for her when the user leaves before her list loads', () => {
    const { rerender } = render(<ConvList {...props('B', [])} />);
    rerender(<ConvList {...props('C', [conv('c', 1)])} />);
    rerender(<ConvList {...props('B', [])} />);
    rerender(<ConvList {...props('B', [conv('a', 40), conv('b', 2)])} />);
    expect(unread('B')).toBeNull();
  });

  it('never counts her replies in the topic the user has open, nor in one they opened and left this visit', () => {
    const { rerender } = render(<ConvList {...props('A', [conv('a', 10), conv('b', 1)])} />);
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

  it('keeps a turn that came while the window was hidden unread when the character changes before it is shown', () => {
    const { rerender } = render(<ConvList {...props('A', [conv('a', 10), conv('b', 1)])} />);
    setVisible(false);
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 2)])} />);
    rerender(<ConvList {...props('D', [conv('d', 1)])} />);
    setVisible(true);
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 2)])} />);
    expect(unread('A')).toBe('1');
  });

  it('archiving or restoring a topic changes nothing unread', () => {
    const { rerender } = render(<ConvList {...props('A', [conv('a', 10), conv('b', 1)], [conv('z', 30, { archived: true })])} />);
    rerender(<ConvList {...props('C', [conv('c', 1)])} />);
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 1)], [conv('z', 30, { archived: true })])} />);
    // Restored.
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 1), conv('z', 30)])} />);
    expect(unread('A')).toBeNull();
    // Archived again, then she answers in another topic.
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 1)], [conv('z', 30, { archived: true })])} />);
    rerender(<ConvList {...props('A', [conv('a', 10), conv('b', 2)], [conv('z', 30, { archived: true })])} />);
    expect(unread('A')).toBe('1');
  });
});
