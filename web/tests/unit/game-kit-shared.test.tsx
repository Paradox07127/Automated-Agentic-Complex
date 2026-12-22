import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlertTip, CommFloat, GameWheel, type GameWheelItem } from '../../src/ui/game';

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

  it('a release on a slot whose item turned into another with the same id runs nothing', () => {
    const onRun = vi.fn();
    const onClose = vi.fn();
    const dances = (first: string): GameWheelItem[] => [{ id: 'dance', label: first, icon: 'play' }, ...ITEMS.slice(1)];
    const view = render(<GameWheel items={dances('舞 A')} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} press={{ phase: 'move', x: 0, y: -80 }} />);
    act(() => void view.rerender(<GameWheel items={dances('舞 B')} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} press={{ phase: 'move', x: 0, y: -80 }} />));
    act(() => void view.rerender(<GameWheel items={dances('舞 B')} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} press={{ phase: 'up', x: 0, y: -80, ms: 400 }} />));
    expect(onRun).not.toHaveBeenCalled();
  });

  it('a release in the centre of a lower level goes back to the level above', () => {
    const onRun = vi.fn();
    const onClose = vi.fn();
    const onBack = vi.fn();
    const at = (press: Press) => <GameWheel items={ITEMS} center={CENTER} label="快捷轮盘" level="dance" onRun={onRun} onBack={onBack} onClose={onClose} press={press} />;
    const view = render(at({ phase: 'move', x: 0, y: -80 }));
    act(() => void view.rerender(at({ phase: 'move', x: 3, y: 2 })));
    act(() => void view.rerender(at({ phase: 'up', x: 3, y: 2, ms: 600 })));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onRun).not.toHaveBeenCalled();
  });
});

describe('AlertTip', () => {
  it('reads out the reason along with the station name', () => {
    render(
      <AlertTip label="异常工位：解读" onClick={() => {}}>
        解读失败：模型没有返回 · 3 分钟前
      </AlertTip>,
    );
    const tip = screen.getByRole('button', { name: '异常工位：解读' });
    const described = tip.getAttribute('aria-describedby');
    expect(described && document.getElementById(described)?.textContent).toBe('解读失败：模型没有返回 · 3 分钟前');
  });
});

describe('CommFloat', () => {
  it('reports the close key, which rides out past the window edge, as a clickable region of its own', () => {
    render(
      <CommFloat name="示例乙" close={<button type="button">关闭</button>}>
        消息
      </CommFloat>,
    );
    const key = screen.getByRole('button', { name: '关闭' });
    const region = key.closest('[data-region]');
    expect(region).not.toBeNull();
    expect(region).not.toBe(key.closest('[data-stub="CommFloat"]'));
  });

  it('a name too long for the title band can be read in full on hover', () => {
    const name = '一个导入时起得很长很长的角色名字，长到标题带上放不下';
    render(<CommFloat name={name}>消息</CommFloat>);
    expect(screen.getByTitle(name).textContent).toBe(name);
  });
});

describe('GameWheel pointer', () => {
  it('a click past the wheel closes it without running the slot in that direction', () => {
    const onRun = vi.fn();
    const onClose = vi.fn();
    render(<GameWheel items={ITEMS} center={CENTER} label="快捷轮盘" onRun={onRun} onClose={onClose} />);
    fireEvent.pointerDown(window, { button: 0, clientX: 300, clientY: -10 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.pointerDown(window, { button: 0, clientX: 178, clientY: 0 });
    expect(onRun).toHaveBeenCalledWith('quiet', 2);
    // The far end of a long slot name, past the icons but inside the shade, still runs that slot.
    fireEvent.pointerDown(window, { button: 0, clientX: 0, clientY: 240 });
    expect(onRun).toHaveBeenLastCalledWith('home', 4);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
