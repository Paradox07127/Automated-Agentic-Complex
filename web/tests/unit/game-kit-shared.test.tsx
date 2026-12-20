import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameWheel, type GameWheelItem } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ITEMS: GameWheelItem[] = [
  { id: 'chat', label: '对话页', icon: 'file', desc: '主窗口打开对话' },
  { id: 'pending', label: '待处理', icon: 'bell', desc: '2 项等你', count: 2 },
  { id: 'quiet', label: '免打扰', icon: 'moon' },
  { id: 'pass', label: '点穿', icon: 'hand' },
  { id: 'home', label: '放回原位', icon: 'loc' },
  { id: 'roam', label: '自由活动', icon: 'sync' },
  { id: 'gift', label: '送礼物', icon: 'redeem', off: '这个角色没有收礼的动作' },
  { id: 'char', label: '角色页', icon: 'user' },
];
const CENTER = { en: 'AGENTIC COMPLEX', name: '示例乙', desc: '待命' };

describe('GameWheel forwarded press', () => {
  type Press = NonNullable<Parameters<typeof GameWheel>[0]['press']>;
  /** The wheel, re-rendered with each press the shell forwards. */
  function pressed(items: readonly (GameWheelItem | null)[] = ITEMS) {
    const onRun = vi.fn();
    const onClose = vi.fn();
    const view = render(<GameWheel items={items} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} />);
    const send = (press: Press) => act(() => void view.rerender(<GameWheel items={items} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} press={press} />));
    return { onRun, onClose, send };
  }

  it('a release in the centre after holding, or after leaving it, closes without running', () => {
    const late = pressed();
    late.send({ phase: 'up', x: 0, y: 0, ms: 250 });
    expect(late.onClose).toHaveBeenCalledTimes(1);
    expect(late.onRun).not.toHaveBeenCalled();
    cleanup();
    const back = pressed();
    back.send({ phase: 'move', x: 0, y: -80 });
    back.send({ phase: 'move', x: 3, y: 2 });
    back.send({ phase: 'up', x: 3, y: 2, ms: 180 });
    expect(back.onClose).toHaveBeenCalledTimes(1);
    expect(back.onRun).not.toHaveBeenCalled();
  });

  it('a release over an empty slot after holding closes without running', () => {
    const { onRun, onClose, send } = pressed(ITEMS.map((i, n) => (n === 3 ? null : i)));
    send({ phase: 'move', x: 70, y: 70 });
    send({ phase: 'up', x: 70, y: 70, ms: 400 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();
  });
});
