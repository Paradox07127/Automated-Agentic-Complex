import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameSeg, GameTabs, LoadBar, Stepper, YellowKey } from '../../src/ui/game';
import { isDisabled } from './dom';

afterEach(cleanup);

const key = (el: Element, k: string) => act(() => void fireEvent.keyDown(el, { key: k }));

describe('GameTabs', () => {
  const tabs = [
    { id: 'look', label: '外观', icon: 'look' as const, micro: 'OUTFIT' },
    { id: 'show', label: '显示', icon: 'eye' as const },
    { id: 'mod', label: '模组设置', icon: 'tune' as const, count: 9, changed: true },
  ];

  it('marks the current tab, moves with ←→ Home End and keeps one tab stop', () => {
    const onChange = vi.fn();
    render(<GameTabs label="外观页签" tabs={tabs} value="look" onChange={onChange} />);
    const list = screen.getByRole('tablist', { name: '外观页签' });
    const tab = (name: string) => within(list).getByRole('tab', { name });
    expect(tab('外观').getAttribute('aria-selected')).toBe('true');
    expect(within(list).getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    key(tab('外观'), 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('show');
    key(tab('外观'), 'ArrowLeft');
    expect(onChange).toHaveBeenLastCalledWith('mod');
    key(tab('外观'), 'End');
    expect(onChange).toHaveBeenLastCalledWith('mod');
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
  it('YellowKey: busy is announced and ignores clicks', () => {
    const go = vi.fn();
    render(
      <>
        <YellowKey label="保存" busy onClick={go} />
        <YellowKey label="停止" icon="stop" onClick={go} />
      </>,
    );
    const save = screen.getByRole('button', { name: '保存' });
    expect(save.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(save);
    expect(go).not.toHaveBeenCalled();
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
    rerender(<Stepper label="保持" value={1.5} min={0} max={600} step={0.5} digits={1} onChange={onChange} />);
    expect((screen.getByRole('spinbutton', { name: '保持' }) as HTMLInputElement).value).toBe('1.5');
  });

  it('Stepper with a format: focusing and leaving an off-grid value without typing keeps it', () => {
    const onChange = vi.fn();
    render(<Stepper label="上下文长度" value={262144} min={16000} max={2000000} step={16000} format={String} onChange={onChange} />);
    const box = screen.getByRole('textbox', { name: '上下文长度' });
    fireEvent.focus(box);
    fireEvent.blur(box);
    fireEvent.focus(box);
    key(box, 'Enter');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: '262000' } });
    key(box, 'Enter');
    expect(onChange).toHaveBeenLastCalledWith(256000);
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
