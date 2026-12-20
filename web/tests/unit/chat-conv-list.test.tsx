import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../../src/domain';
import { ConvList, type ConvListProps } from '../../src/pages/chat/ConvList';
import { manageItems } from '../../src/pages/chat/manage';

afterEach(cleanup);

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
  it('without a search the 已归档 button folds them', () => {
    render(<ConvList {...props()} />);
    const toggle = screen.getByRole('button', { name: '已归档 1' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('旧版协议的问题')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('旧版协议的问题')).toBeTruthy();
  });

  it('a search shows the archived hits at once and hides the button', () => {
    render(<ConvList {...props()} />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索话题' }), { target: { value: '协议' } });
    expect(screen.getByText('旧版协议的问题')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /已归档/ })).toBeNull();
  });
});

describe('her contact line and the topic rows', () => {
  afterEach(() => localStorage.clear());

  it('her head is on the contact line with her unread count; the topic rows carry no head, only a mark on the one with unread lines', () => {
    localStorage.setItem('ef.chat.seenTurns.si', JSON.stringify({ a: 1, b: 1, z: 1 }));
    render(<ConvList {...props({ contact: { id: 'si', name: '示例乙', head: '/si.png' }, conversations: [conv('a', '周报整理', { active: true }), conv('b', '十月开销', { turn_count: 3 })] })} />);
    const contact = document.querySelector('[data-contact="si"]')!;
    expect(contact.querySelector('img')?.getAttribute('src')).toBe('/si.png');
    expect(contact.querySelector('[data-unread]')?.getAttribute('data-unread')).toBe('2');
    expect(document.querySelectorAll('[data-topic] img, [data-topic] [aria-hidden="true"] > i')).toHaveLength(0);
    expect([...document.querySelectorAll<HTMLElement>('[data-topic]:has([data-unread])')].map((row) => row.dataset.topic)).toEqual(['b']);
  });

  it('the topic her desktop lines go to comes first with 默认 and says so; the others sit under 话题 n', () => {
    render(<ConvList {...props({ conversations: [conv('b', '十月开销', { pinned: true }), conv('a', '周报整理', { active: true })], selected: 'b' })} />);
    const rows = [...document.querySelectorAll<HTMLElement>('[data-topic]')];
    expect(rows.map((row) => row.dataset.topic)).toEqual(['a', 'b']);
    expect(rows[0]!.textContent).toContain('默认');
    expect(rows[0]!.textContent).toContain('桌面上和角色说的话都接在这里');
    expect(rows.filter((row) => row.textContent?.includes('默认')).map((row) => row.dataset.topic)).toEqual(['a']);
    expect(rows.filter((row) => row.getAttribute('aria-pressed') === 'true').map((row) => row.dataset.topic)).toEqual(['b']);
    expect(screen.getByText('话题').parentElement?.textContent).toBe('话题1');
  });

  it('a topic row ends with its time, pinned or not, and no 置顶 or 执行中 mark', () => {
    render(<ConvList {...props({ busy: true, conversations: [conv('a', '周报整理', { active: true, pinned: true }), conv('b', '十月开销', { pinned: true, updated_at: NOW - 3 * 86_400_000 })] })} />);
    const b = document.querySelector<HTMLElement>('[data-topic="b"]')!;
    const d = new Date(NOW - 3 * 86_400_000);
    expect(b.textContent).toContain(`${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    expect(document.body.textContent).not.toMatch(/置顶|执行中/);
  });

  it('a topic\'s menu has no 设为默认: opening the topic is that', () => {
    const acts = { restore: () => {}, pin: () => {}, archive: () => {}, rename: () => {}, remove: () => {} };
    const labels = (c: Conversation, busy = false) => manageItems(c, busy, acts).flatMap((i) => (i.kind === 'item' ? [i.label] : []));
    expect(labels(conv('b', '十月开销'))).toEqual(['置顶', '重命名', '归档', '删除…']);
    expect(labels(conv('b', '十月开销'), true)).not.toContain('设为默认');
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

  it('a title box for a row the search hides clears the search', () => {
    const { rerender } = render(<ConvList {...props()} />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索话题' }), { target: { value: '开销' } });
    rerender(<ConvList {...props({ renaming: 'a' })} />);
    expect((screen.getByRole('textbox', { name: '搜索话题' }) as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('textbox', { name: '话题名称' })).toBeTruthy();
  });
});
