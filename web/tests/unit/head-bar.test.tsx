// The top bar's heads (对话页 and 角色页 share one row) and the chat page's topic column under them, which has no contact line.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Conversation } from '../../src/domain';
import { HeadStrip } from '../../src/pages/character/HeadStrip';
import { CharTabs } from '../../src/pages/chat/CharTabs';
import { ConvList, type ConvListProps } from '../../src/pages/chat/ConvList';

const noop = () => {};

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
  window.location.hash = '';
});

describe('the top bar heads', () => {
  it('chat: the shared head strip, no names, no formation mark and no add slot; screen readers hear which one is on the desktop', () => {
    render(<CharTabs chars={[{ id: 'si', name: '示例乙' }, { id: 'jia', name: '示例甲' }]} selected="jia" present="si" onPick={noop} menuFor={() => []} />);
    const bar = screen.getByRole('tablist', { name: '角色' });
    expect(bar.dataset.stub).toBe('HeadStrip');
    expect(bar.textContent).not.toContain('示例乙');
    expect(bar.textContent).not.toContain('示例甲');
    expect(within(bar).getAllByRole('tab').map((h) => h.getAttribute('aria-label'))).toEqual(['示例乙，在桌面', '示例甲']);
    expect(bar.querySelectorAll('[data-in-use], [data-mark]')).toHaveLength(0);
    expect(within(bar).queryByRole('button', { name: '导入角色' })).toBeNull();
    expect(bar.textContent).not.toContain('+');
  });

  it('chat: E steps to the next character and Q back, through the shared strip', () => {
    const picked: string[] = [];
    render(<CharTabs chars={[{ id: 'si', name: '示例乙' }, { id: 'jia', name: '示例甲' }]} selected="si" present="si" onPick={(id) => picked.push(id)} menuFor={() => []} />);
    fireEvent.keyDown(document.body, { key: 'e' });
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(picked).toEqual(['jia', 'jia']);
  });

  it('chat: arrow keys on a head move to the next', () => {
    const picked: string[] = [];
    render(<CharTabs chars={[{ id: 'si', name: '示例乙' }, { id: 'jia', name: '示例甲' }]} selected="si" present="si" onPick={(id) => picked.push(id)} menuFor={() => []} />);
    const bar = screen.getByRole('tablist', { name: '角色' });
    fireEvent.keyDown(within(bar).getByRole('tab', { name: '示例乙，在桌面' }), { key: 'ArrowRight' });
    expect(picked).toEqual(['jia']);
  });

  it('character: draws no names and marks only the current one with the formation mark', () => {
    const roster = [
      { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
      { id: 'jia', name: '示例甲', en: 'JIA', active: false, voice: true, appearances: [] },
    ];
    render(<HeadStrip roster={roster} current="si" pending={null} offline={false} importing={false} onPick={noop} />);
    const bar = screen.getByRole('group', { name: '角色头像' });
    expect(bar.textContent).not.toContain('示例乙');
    expect(bar.textContent).not.toContain('示例甲');
    const using = [...bar.querySelectorAll('[data-in-use]')];
    expect(using.map((h) => h.getAttribute('aria-label'))).toEqual(['示例乙']);
    expect(using[0]!.querySelector('[data-mark="in-use"]')).not.toBeNull();
  });
});

const NOW = 1_700_000_000_000;
const conv = (id: string, turns: number, over: Partial<Conversation> = {}): Conversation => ({
  id, character_id: 'si', title: id, group: '今天', updated_at: NOW, created_at: NOW, revision: 1, pinned: false, active: false, turn_count: turns, preview: '', archived: false, ...over,
});

const props = (turns: number, over: Partial<ConvListProps> = {}): ConvListProps => ({
  who: '示例乙',
  charId: 'si',
  conversations: [conv('a', 2, { active: true }), conv('b', turns)],
  archived: [conv('z', 40, { archived: true })],
  selected: 'a',
  busy: false,
  now: NOW,
  onSelect: noop,
  onNew: noop,
  manageItems: () => [],
  renaming: null,
  onRenaming: noop,
  onRename: noop,
  onDelete: noop,
  ...over,
});

describe('the topic column under the heads', () => {
  /** The unread marks on her topic rows, summed; null with none. */
  const unread = () => {
    const marks = [...document.querySelectorAll('[data-topic] [data-unread]')].map((m) => Number(m.getAttribute('data-unread')));
    return marks.length ? String(marks.reduce((n, x) => n + x, 0)) : null;
  };

  it('opens with the search: no contact line, head or message count above it', () => {
    render(<ConvList {...props(3)} />);
    const nav = screen.getByRole('navigation', { name: '话题' });
    expect(nav.firstElementChild?.getAttribute('data-stub')).toBe('SearchField');
    expect(nav.querySelector('[data-contact]')).toBeNull();
    expect(nav.textContent).not.toContain('条消息');
  });

  it('turns that came after the user left her, outside the open topic, show as unread on their row and hold until they leave her again', () => {
    const jia = props(1, { who: '示例甲', charId: 'jia', conversations: [conv('j', 1, { character_id: 'jia' })] });
    const { rerender } = render(<ConvList {...props(3)} />);
    // Her first visit: nothing unread.
    expect(unread()).toBeNull();

    // The user leaves her for another character; three turns come meanwhile.
    rerender(<ConvList {...jia} />);
    rerender(<ConvList {...props(6)} />);
    expect(unread()).toBe('3');
    // Still there while the user looks.
    rerender(<ConvList {...props(6)} />);
    expect(unread()).toBe('3');

    // The window hidden is leaving her: shown again, they are read.
    setVisible(false);
    setVisible(true);
    expect(unread()).toBeNull();

    // Turns that come while she is open and the window hidden show once it is shown again.
    setVisible(false);
    rerender(<ConvList {...props(8)} />);
    setVisible(true);
    expect(unread()).toBe('2');
  });
});
