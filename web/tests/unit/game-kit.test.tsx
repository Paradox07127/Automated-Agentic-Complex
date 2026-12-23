import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AlertTip, CharCard, CharMeta, ChatLine, CommFloat, DarkRow, FeatureCard, FitAdd, FitCell, GameSeg, GameTabs, GameWheel, LoadBar, MailNote, MoreMenu, NewsBanner, OptionStack, PkgRow, RowMenu, SideKV,
  StateGlyph, StationCard, StatusMark, Stepper, WatchKey, YellowKey, type GameWheelItem,
} from '../../src/ui/game';
import { gameClips } from '../../src/design/gameClips.generated';
import { RailCell } from '../../src/ui/game/RailCell';
import railStyles from '../../src/ui/game/RailCell.module.css';
import keyStyles from '../../src/ui/game/WatchKey.module.css';
import { isDisabled } from './dom';

afterEach(cleanup);

const key = (el: Element, k: string) => act(() => void fireEvent.keyDown(el, { key: k }));

describe('GameTabs', () => {
  const tabs = [
    { id: 'look', label: '外观', icon: 'look' as const, micro: 'OUTFIT' },
    { id: 'show', label: '显示', icon: 'eye' as const },
    { id: 'mod', label: '模组设置', icon: 'tune' as const },
  ];

  it('marks the current tab, moves with ←→ Home End and keeps one tab stop', () => {
    const onChange = vi.fn();
    const { rerender } = render(<GameTabs label="外观页签" tabs={tabs} value="look" onChange={onChange} />);
    const list = screen.getByRole('tablist', { name: '外观页签' });
    const tab = (name: string) => within(list).getByRole('tab', { name });
    expect(tab('外观').getAttribute('aria-selected')).toBe('true');
    expect(within(list).getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    key(tab('外观'), 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('show');
    key(tab('外观'), 'ArrowLeft');
    expect(onChange).toHaveBeenLastCalledWith('mod');
    // From the middle tab End and Home lead to different tabs.
    rerender(<GameTabs label="外观页签" tabs={tabs} value="show" onChange={onChange} />);
    key(tab('显示'), 'End');
    expect(onChange).toHaveBeenLastCalledWith('mod');
    key(tab('显示'), 'Home');
    expect(onChange).toHaveBeenLastCalledWith('look');
  });

  describe('the 「+N」 menu', () => {
    // Every tab and the 「+N」 key are 100 px wide; the bar is `avail` wide.
    let avail = 150;
    const resized: Array<() => void> = [];
    beforeEach(() => {
      avail = 150;
      resized.length = 0;
      vi.stubGlobal('ResizeObserver', class {
        constructor(cb: () => void) {
          resized.push(cb);
        }
        observe() {}
        disconnect() {}
      });
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => avail);
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 100 } as DOMRect);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    function Tabs() {
      const [v, setV] = useState('look');
      return <GameTabs label="外观页签" tabs={tabs} value={v} onChange={setV} />;
    }

    it('opens with focus on its first item, moves with ↑↓ Home End, and a pick leaves focus on the picked tab', async () => {
      render(<Tabs />);
      act(() => void fireEvent.click(screen.getByRole('button', { name: /2/ })));
      const items = screen.getAllByRole('menuitem');
      expect(document.activeElement).toBe(items[0]);
      key(items[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(items[1]);
      key(items[1]!, 'Home');
      expect(document.activeElement).toBe(items[0]);
      key(items[0]!, 'End');
      expect(document.activeElement).toBe(items[1]);
      act(() => void fireEvent.click(items[1]!));
      await act(() => new Promise((r) => requestAnimationFrame(r)));
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: '模组设置' }));
    });

    it('closes when the bar grows to hold every tab, so Esc reaches the top bar and narrowing again does not reopen it', () => {
      render(<Tabs />);
      act(() => void fireEvent.click(screen.getByRole('button', { name: /2/ })));
      expect(screen.getByRole('menu')).toBeTruthy();
      avail = 1000;
      act(() => resized.forEach((cb) => cb()));
      const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      document.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(false);
      avail = 150;
      act(() => resized.forEach((cb) => cb()));
      expect(screen.queryByRole('menu')).toBeNull();
    });
  });
});

describe('RowMenu', () => {
  function Row() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen((v) => !v)}>
          ···
        </button>
        {open && <RowMenu label="菜单" items={[{ label: '恢复默认', onSelect: () => undefined }]} onClose={() => setOpen(false)} />}
      </>
    );
  }

  it('under StrictMode the ··· that opened it still closes it, and Esc gives focus back to it', () => {
    render(
      <StrictMode>
        <Row />
      </StrictMode>,
    );
    const more = screen.getByRole('button', { name: '···' });
    more.focus();
    act(() => void fireEvent.click(more));
    expect(document.activeElement).toBe(screen.getByRole('menuitem'));
    act(() => {
      fireEvent.mouseDown(more);
      fireEvent.click(more);
    });
    expect(screen.queryByRole('menu')).toBeNull();
    more.focus();
    act(() => void fireEvent.click(more));
    key(screen.getByRole('menuitem'), 'Escape');
    expect(document.activeElement).toBe(more);
  });

  it('opened with nothing focused, a click elsewhere closes it', () => {
    const onClose = vi.fn();
    render(
      <>
        <p>别处</p>
        <RowMenu label="菜单" items={[{ label: '恢复默认', onSelect: () => undefined }]} onClose={onClose} />
      </>,
    );
    act(() => void fireEvent.mouseDown(screen.getByText('别处')));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('FeatureCard', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a fact tag wrapped onto the cut-off second line is out of the Tab order', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return this.textContent === '⌘K' ? 24 : 0;
    });
    render(
      <FeatureCard
        title="截图翻译"
        titleId="f"
        info="i"
        control={null}
        desc="d"
        on
        facts={[
          { label: '屏幕录制 · 未授权', tone: 'need', onClick: () => undefined },
          { label: '⌘K', onClick: () => undefined },
        ]}
      />,
    );
    expect(getComputedStyle(screen.getByRole('button', { name: '屏幕录制 · 未授权' })).visibility).not.toBe('hidden');
    expect(getComputedStyle(screen.getByText('⌘K')).visibility).toBe('hidden');
  });
});

describe('NewsBanner', () => {
  it('keeps the item shown when a new one arrives in front, so a click opens the one aimed at', () => {
    const go = { a: vi.fn(), b: vi.fn(), c: vi.fn() };
    const news = (k: keyof typeof go) => ({ kind: '公告', title: `标题 ${k}`, at: '10:00', go: go[k] });
    const box = { x: 0, y: 0, width: 300, height: 70 };
    const { rerender } = render(<NewsBanner box={box} still items={[news('a'), news('b')]} />);
    act(() => void fireEvent.click(screen.getByRole('button', { name: /下一条|Next/ })));
    rerender(<NewsBanner box={box} still items={[news('c'), news('a'), news('b')]} />);
    act(() => void fireEvent.click(screen.getByRole('button', { name: /标题/ })));
    expect(go.b).toHaveBeenCalled();
    expect(go.a).not.toHaveBeenCalled();
  });

  it('keeps the item shown by its id when another with the same words and minute is next to it', () => {
    const go = { a: vi.fn(), b: vi.fn(), c: vi.fn() };
    const news = (k: keyof typeof go, title: string) => ({ id: k, kind: '公告', title, at: '10:05', go: go[k] });
    const box = { x: 0, y: 0, width: 300, height: 70 };
    const { rerender } = render(<NewsBanner box={box} still count={3} items={[news('a', 'done'), news('b', 'done'), news('c', 'other')]} />);
    act(() => void fireEvent.click(screen.getByRole('button', { name: /下一条|Next/ })));
    rerender(<NewsBanner box={box} still count={2} items={[news('a', 'done'), news('b', 'done')]} />);
    act(() => void fireEvent.click(screen.getByRole('button', { name: /done/ })));
    expect(go.b).toHaveBeenCalled();
    expect(go.a).not.toHaveBeenCalled();
  });
});

describe('ChatLine', () => {
  it('draws a person icon for the user, and for her when her head art is missing or does not load', () => {
    const { container } = render(
      <>
        <ChatLine kind="me">帮我补上吧</ChatLine>
        <ChatLine head="/missing.png">好</ChatLine>
        <ChatLine>在</ChatLine>
      </>,
    );
    act(() => void fireEvent.error(container.querySelector('[data-head] img')!));
    expect([...container.querySelectorAll('[data-head]')].map((h) => h.querySelector('svg') != null)).toEqual([true, true, true]);
  });
});

describe('CharCard', () => {
  it('each part of what she is doing is its own box, so each is cut short on its own and none is left as a bare │ …', () => {
    render(<CharCard box={{ width: 300, height: 100 }} name="陈千语" doing="App: Terminal │ Writing code" onClick={() => {}} />);
    expect(screen.getByText('App: Terminal')).toBeTruthy();
    expect(screen.getByText('Writing code')).toBeTruthy();
    expect(screen.getByRole('button', { description: /App: Terminal\s*│\s*Writing code/ })).toBeTruthy();
  });

  it('keeps each │ in one box with the part after it, so a part with no room goes as a whole and the first is never cut for it', () => {
    render(<CharCard box={{ width: 300, height: 100 }} name="陈千语" doing="App: Terminal │ Writing code" onClick={() => {}} />);
    expect(screen.getByText('│').parentElement?.textContent?.trim()).toBe('│ Writing code');
  });

  it('without head art the portrait shows her name’s first letter, not an empty grey square', () => {
    const { container } = render(<CharCard box={{ width: 300, height: 100 }} name="陈千语" onClick={() => {}} />);
    expect(container.querySelector('[data-initial]')?.getAttribute('data-initial')).toBe('陈');
  });
});

describe('FitCell', () => {
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).animate;
  });

  it('plays its entrance on the cell', () => {
    const run = vi.fn(() => ({ play() {}, pause() {}, finish() {}, cancel() {}, finished: Promise.resolve() }) as unknown as Animation);
    Element.prototype.animate = run;
    render(<FitCell label="常服" source="own" i={2} />);
    expect(run.mock.contexts).toContain(screen.getByRole('button', { name: '常服' }));
  });

  it('draws the MOD mark with the shared blue Pill, as the motion list marks an import', () => {
    render(<FitCell label="夏装" source="imported" mark="MOD" />);
    const pill = screen.getByRole('button', { name: '夏装' }).querySelector('[data-stub="Pill"]');
    expect(pill?.getAttribute('data-tone')).toBe('info');
    expect(pill?.textContent).toBe('MOD');
  });

  it('FitAdd breaks its words only between words, never inside a Chinese or katakana word', () => {
    const { rerender } = render(<FitAdd label="导入外观模组" onClick={() => {}} />);
    const label = () => screen.getByRole('button').querySelector('span')!.innerHTML;
    expect(label()).toBe('导入<wbr>外观<wbr>模组');
    rerender(<FitAdd label="外見MODをインポート" onClick={() => {}} />);
    expect(label()).toBe('外見<wbr>MOD<wbr>を<wbr>インポート');
  });
});

describe('PkgRow', () => {
  it('a package that cannot be switched to now keeps its name key focusable, so the keyboard reaches its row keys', () => {
    const onClick = vi.fn();
    render(
      <ul>
        <PkgRow name="佩丽卡" version="1.0.3" size="411 MB" open={{ onClick, disabled: true, title: '角色未运行' }} acts={<button type="button">导出</button>} />
      </ul>,
    );
    const who = screen.getByRole('button', { name: /佩丽卡/ });
    expect(isDisabled(who)).toBe(true);
    who.focus();
    expect(document.activeElement).toBe(who);
    act(() => void fireEvent.click(who));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('MailNote', () => {
  it('Esc that cancels an input-method candidate keeps the edited sentence', () => {
    const onText = vi.fn();
    render(<MailNote title="t" kind="k" time="1" lead="l" quote={{ title: 'q', body: 'b' }} text="改过的句子ni" original="原句" textLabel="句子" onText={onText} />);
    const box = screen.getByRole('textbox', { name: '句子' });
    act(() => void fireEvent.keyDown(box, { key: 'Escape', isComposing: true }));
    act(() => void fireEvent.keyDown(box, { key: 'Escape', keyCode: 229 }));
    expect(onText).not.toHaveBeenCalled();
    key(box, 'Escape');
    expect(onText).toHaveBeenCalledWith('原句');
  });
});

describe('GameSeg', () => {
  const speed = [
    { value: '0.5', label: '0.5×' },
    { value: '1', label: '1×' },
    { value: '2', label: '2×' },
  ];

  it('two options: a click anywhere, the selected one included, flips; three options keep click-to-pick', () => {
    const onoff = [
      { value: 'on', label: '开' },
      { value: 'off', label: '关' },
    ];
    const two = vi.fn();
    render(<GameSeg label="二选一" options={onoff} value="on" onChange={two} />);
    fireEvent.click(screen.getByRole('radio', { name: '开' }));
    expect(two).toHaveBeenLastCalledWith('off');
    const three = vi.fn();
    render(<GameSeg label="三选一" options={speed} value="1" onChange={three} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '三选一' })).getByRole('radio', { name: '1×' }));
    expect(three).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '三选一' })).getByRole('radio', { name: '2×' }));
    expect(three).toHaveBeenLastCalledWith('2');
  });

  it('a locked GameSeg ignores keys', () => {
    const onoff = [
      { value: 'on', label: '开' },
      { value: 'off', label: '关' },
    ];
    const onChange = vi.fn();
    render(<GameSeg label="思考" options={onoff} value="on" disabled onChange={onChange} />);
    key(screen.getByRole('radiogroup'), 'ArrowRight');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('variants the pages asked for', () => {
  it('YellowKey: a click calls onClick once', () => {
    const go = vi.fn();
    render(<YellowKey label="停止" icon="stop" onClick={go} />);
    const stop = screen.getByRole('button', { name: '停止' });
    fireEvent.click(stop);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('Stepper with numbers: arrows step (Shift by big), typing commits on Enter, values are kept in range', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<Stepper label="权重" value={5} min={1} max={100000} step={1} big={10} changed onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '权重' }) as HTMLInputElement;
    expect(box.value).toBe('5');
    expect(container.querySelector('[data-stub="Stepper"]')?.hasAttribute('data-changed')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '权重：增加' }));
    expect(onChange).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByRole('button', { name: '权重：减少' }), { shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(1);
    fireEvent.change(box, { target: { value: '200000' } });
    key(box, 'Enter');
    expect(onChange).toHaveBeenLastCalledWith(100000);
    rerender(<Stepper label="权重" value={1} min={1} max={100000} step={1} onChange={onChange} />);
    expect(isDisabled(screen.getByRole('button', { name: '权重：减少' }))).toBe(true);
  });
});

describe('what a screen reader hears on a card', () => {
  it('CharCard: what she is doing and the outfit line describe the card', () => {
    render(<CharCard box={{ width: 300, height: 100 }} name="陈千语" doing="在看你写代码" meta={<CharMeta outfit="常服" fps="60" />} onClick={() => {}} />);
    expect(screen.getByRole('button', { name: '角色：陈千语', description: /在看你写代码.*60 FPS/ })).toBeTruthy();
  });

  it('StationCard: the figure, its note and the sub line describe the card', () => {
    render(<StationCard no="01" micro="OBSERVE" icon="eye" name="观察" value="12" unit="/40" note="今日截图" sub="最近 6 次" state="running" onSelect={() => {}} />);
    expect(screen.getByRole('button', { name: /^观察：/, description: /12\/40.*今日截图.*最近 6 次/ })).toBeTruthy();
  });

  it('DarkRow: a dance already in the setlist says its place there', () => {
    render(<DarkRow title="极乐净土" queue={2} onPress={() => {}} />);
    expect(screen.getByRole('button', { name: /极乐净土.*演出列表第 2 首/ })).toBeTruthy();
  });
});

describe('MoreMenu', () => {
  it('a key press opens the menu after a press that closed it ended off the key', () => {
    render(<MoreMenu label="管理" items={[{ kind: 'item', label: '重命名', onSelect: () => {} }]} />);
    const more = screen.getByRole('button', { name: '管理' });
    fireEvent.click(more);
    expect(screen.queryByRole('menu')).not.toBeNull();
    // The press closes the menu; the pointer leaves the key before it is released, so no click follows.
    fireEvent.pointerDown(more, { button: 0 });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(more, { detail: 0 });
    expect(screen.queryByRole('menu')).not.toBeNull();
  });
});

describe('SideKV', () => {
  it('two rows with the same key are two rows to React', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<SideKV look="place" items={[{ key: '任务', value: '分组' }, { key: '任务', value: '编辑器' }]} />);
    expect(error.mock.calls.filter((c) => String(c[0]).includes('same key'))).toEqual([]);
    error.mockRestore();
  });
});

describe('LoadBar', () => {
  describe('done', () => {
    afterEach(() => {
      vi.useRealTimers();
      document.documentElement.removeAttribute('data-reduce-motion');
    });

    it('drops the sweep when the share falls back before it ends', () => {
      vi.useFakeTimers();
      const onDone = vi.fn();
      const { rerender } = render(<LoadBar fraction={1} onDone={onDone} />);
      act(() => vi.advanceTimersByTime(200));
      rerender(<LoadBar fraction={0.4} onDone={onDone} />);
      expect(screen.getByRole('progressbar').hasAttribute('data-done')).toBe(false);
      act(() => vi.advanceTimersByTime(2000));
      expect(onDone).not.toHaveBeenCalled();
    });

    it('calls onDone without waiting under reduced motion', () => {
      vi.useFakeTimers();
      document.documentElement.setAttribute('data-reduce-motion', '');
      const onDone = vi.fn();
      render(<LoadBar fraction={1} onDone={onDone} />);
      act(() => vi.advanceTimersByTime(0));
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });
});

describe('OptionStack presses', () => {
  it('reports a release as an end and a cancelled or lost press as a cancel, once each', () => {
    const onPressEnd = vi.fn();
    render(<OptionStack items={[{ id: 'talk', label: '说话', icon: 'mic' }]} onPick={() => {}} onPressEnd={onPressEnd} />);
    const row = screen.getByRole('button', { name: '说话' });
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(row, { pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    expect(onPressEnd.mock.calls).toEqual([['talk', 'up']]);
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.pointerCancel(row, { pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    fireEvent.pointerDown(row, { button: 0, pointerId: 1 });
    fireEvent.lostPointerCapture(row, { pointerId: 1 });
    expect(onPressEnd.mock.calls).toEqual([['talk', 'up'], ['talk', 'cancel'], ['talk', 'cancel']]);
  });

  it('a press the row did not take, released over the next row, leaves the next key press alone', () => {
    const onPick = vi.fn();
    render(<OptionStack items={[{ id: 'talk', label: '说话', icon: 'mic' }, { id: 'look', label: '外观', icon: 'look' }]} onPick={onPick} />);
    const talk = screen.getByRole('button', { name: '说话' });
    const look = screen.getByRole('button', { name: '外观' });
    talk.getBoundingClientRect = () => new DOMRect(0, 0, 100, 40);
    // A right press is not captured: the release lands on the row under the pointer and the click on their parent.
    fireEvent.pointerDown(talk, { button: 2, pointerId: 1 });
    fireEvent.pointerUp(look, { pointerId: 1, clientX: 50, clientY: 60 });
    fireEvent.click(look, { detail: 0 });
    expect(onPick).toHaveBeenCalledWith('look');
  });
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

describe('turning marks', () => {
  // A transform animated on a shape inside an SVG is drawn again on every frame; on the <svg> itself it can be composited.
  it('turn their whole <svg>, whose faint full ring looks the same at any angle', () => {
    const { container } = render(
      <>
        <StatusMark shape="working" label="在忙" state />
        <StateGlyph shape="ring" />
      </>,
    );
    const spinning = [...container.querySelectorAll('[data-spin]')];
    expect(spinning.map((el) => el.tagName)).toEqual(['svg', 'svg']);
    for (const svg of spinning) expect(svg.querySelector('circle')?.getAttribute('opacity')).toBe('0.3');
  });
});

describe('WatchKey hover', () => {
  it('a key this machine cannot use neither brightens nor sinks under the pointer', () => {
    // The key's own rules under the test build's class names; jsdom never matches :hover, so a [data-hover] stands in.
    const css = readFileSync(join(process.cwd(), 'src/ui/game/WatchKey.module.css'), 'utf8')
      .replace(/:global\(([^)]*)\)/g, '$1')
      .replace(/\.([a-z]\w*)\b/gi, (m, n: string) => (keyStyles[n] ? `.${keyStyles[n]}` : m))
      .replace(/:hover/g, '[data-hover]');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    try {
      render(<WatchKey box={{ width: 80, height: 80 }} shift={[4, 4]} icon="search" title="搜索" off="这台机器做不了" onClick={() => {}} />);
      const key = screen.getByRole<HTMLButtonElement>('button', { name: '搜索' });
      const face = key.querySelector<HTMLElement>('[data-tone]')!;
      key.setAttribute('data-hover', '');
      expect(getComputedStyle(face).getPropertyValue('--lit')).toBe('');
      expect(getComputedStyle(face).getPropertyValue('--sink')).toBe('');
      key.disabled = false;
      expect(getComputedStyle(face).getPropertyValue('--sink').trim()).toBe('0.5');
    } finally {
      sheet.remove();
    }
  });
});

describe('RailCell select clip', () => {
  it('the current cell\'s barcode rests at the opacity charMenuSelectIn ends it on, so it does not jump when the clip lets go', () => {
    const css = readFileSync(join(process.cwd(), 'src/ui/game/RailCell.module.css'), 'utf8')
      .replace(/:global\(([^)]*)\)/g, '$1')
      .replace(/\.([a-z]\w*)\b/gi, (m, n: string) => (railStyles[n] ? `.${railStyles[n]}` : m));
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    try {
      render(<RailCell label="外观" icon="backpack_icon" current />);
      const band = screen.getByRole('button', { name: '外观' }).querySelector<HTMLElement>('[data-g="deco"]')!;
      const deco = gameClips.charMenuSelectIn.tracks.find((tr) => tr.key === 'deco' && tr.property === 'opacity')!;
      const rest = getComputedStyle(band).opacity;
      expect(Number(rest === '' ? 1 : rest)).toBe(deco.keyframes.at(-1)!.value);
    } finally {
      sheet.remove();
    }
  });
});
