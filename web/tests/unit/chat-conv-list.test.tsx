import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../../src/domain';
import { ConvList, type ConvListProps } from '../../src/pages/chat/ConvList';
import { setCharacterGender } from '../../src/i18n';

afterEach(() => {
  cleanup();
  localStorage.removeItem('ef.chat.seenTurns.si');
});

const NOW = 1_700_000_000_000;
const conv = (id: string, title: string, over: Partial<Conversation> = {}): Conversation => ({
  id, character_id: 'si', title, group: '今天', updated_at: NOW, created_at: NOW, revision: 1, pinned: false, active: false, turn_count: 1, preview: '', archived: false, ...over,
});

const props = (over: Partial<ConvListProps> = {}): ConvListProps => ({
  who: '示例乙',
  contact: null,
  conversations: [conv('a', '周报整理', { active: true }), conv('b', '十月开销')],
  archived: [conv('z', '旧版协议的问题', { archived: true })],
  selected: 'a',
  busy: false,
  now: NOW,
  onSelect: () => {},
  onNew: () => {},
  manageItems: () => [],
  renaming: null,
  onRenaming: () => {},
  onRename: () => {},
  onDelete: () => {},
  ...over,
});

describe('archived topics and a search', () => {
  it('a search shows the archived hits at once and hides the button', () => {
    render(<ConvList {...props()} />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索话题' }), { target: { value: '协议' } });
    expect(screen.getByText('旧版协议的问题')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /已归档/ })).toBeNull();
  });

  it('a search ignores letter case', () => {
    render(<ConvList {...props({ conversations: [conv('a', '周报整理', { active: true }), conv('b', 'Dinner plans')] })} />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索话题' }), { target: { value: 'dinner' } });
    expect(screen.getByText('Dinner plans')).toBeTruthy();
  });
});

it('shows her unread count on the contact and flags only the topic with new replies', () => {
  localStorage.setItem('ef.chat.seenTurns.si', JSON.stringify({ a: 1, b: 1 }));
  render(<ConvList {...props({
    contact: { id: 'si', name: '示例乙', head: '/si.png' },
    conversations: [conv('a', '周报整理', { active: true }), conv('b', '十月开销', { turn_count: 3 })],
  })} />);
  const contact = document.querySelector('[data-contact="si"]')!;
  expect(contact.textContent).toContain('示例乙');
  expect(contact.textContent).toContain('4 轮对话');
  expect(contact.querySelector('img')?.getAttribute('src')).toBe('/si.png');
  expect(contact.querySelector('[data-unread]')?.getAttribute('data-unread')).toBe('2');
  expect(document.querySelector('[data-topic="b"] [data-unread]')).not.toBeNull();
  expect(document.querySelector('[data-topic="a"] [data-unread]')).toBeNull();
});

describe('topics below the column foot', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fades the foot while topics lie below it, and not once scrolled to the end', () => {
    const resized: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) {
        resized.push(cb);
      }
      observe() {}
      disconnect() {}
    });
    render(<ConvList {...props()} />);
    const list = document.querySelector('[data-topic="a"]')!.closest('[role="group"]')!.parentElement!;
    let top = 0;
    Object.defineProperty(list, 'clientHeight', { get: () => 382 });
    Object.defineProperty(list, 'scrollHeight', { get: () => 481 });
    Object.defineProperty(list, 'scrollTop', { get: () => top });
    resized.forEach((cb) => cb());
    expect(list.hasAttribute('data-after')).toBe(true);
    top = 99;
    fireEvent.scroll(list);
    expect(list.hasAttribute('data-after')).toBe(false);
  });
});

describe('renaming', () => {
  it('saves against the revision the box opened with, not a newer one a refresh brought', () => {
    const onRename = vi.fn();
    const { rerender } = render(<ConvList {...props({ renaming: 'b', onRename })} />);
    rerender(<ConvList {...props({ renaming: 'b', onRename, conversations: [conv('a', '周报整理', { active: true }), conv('b', '十月开销', { revision: 2 })] })} />);
    const box = screen.getByRole('textbox', { name: '话题名称' });
    fireEvent.change(box, { target: { value: '十月账单' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename.mock.calls[0]![0]).toMatchObject({ id: 'b', revision: 1 });
    expect(onRename.mock.calls[0]![1]).toBe('十月账单');
  });
});

describe('the 默认 topic names the listed character', () => {
  afterEach(() => setCharacterGender(undefined));

  it('says 他 of a man listed while a woman is on the desk', () => {
    setCharacterGender('female');
    render(<ConvList {...props({ contact: { id: 'argentflow', name: '明河', gender: 'male' } })} />);
    expect(screen.getByText('桌面上和他说的话都接在这里')).toBeTruthy();
  });
});
