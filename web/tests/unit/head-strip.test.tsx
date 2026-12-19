// The shared heads strip: the current head, a switch in progress, the states that block a switch, Q / E, the in-use mark, the add slot.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeadStrip, type HeadStripProps } from '../../src/ui/game';
import { isDisabled } from './dom';

afterEach(cleanup);

const HEADS: HeadStripProps['heads'] = [
  { id: 'a', name: '甲', inUse: true },
  { id: 'b', name: '乙' },
  { id: 'c', name: '丙' },
];

const strip = (p: Partial<HeadStripProps> = {}) => render(<HeadStrip label="角色" heads={HEADS} current="a" onPick={() => {}} {...p} />);
const head = (name: string) => screen.getByRole('button', { name });

describe('HeadStrip', () => {
  it('marks the current head and picks another on a click', () => {
    const onPick = vi.fn();
    strip({ onPick });
    expect(screen.getByRole('group', { name: '角色' })).toBeTruthy();
    expect(head('甲').getAttribute('aria-current')).toBe('true');
    expect(head('乙').hasAttribute('aria-current')).toBe(false);
    fireEvent.click(head('甲'));
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(head('乙'));
    expect(onPick).toHaveBeenCalledWith('b');
  });

  it('as tabs, selects the current head and steps with the arrow keys', () => {
    const onPick = vi.fn();
    strip({ tabs: true, onPick });
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowLeft' });
    expect(onPick).toHaveBeenCalledWith('c');
  });

  it('turns a ring on the switch target and blocks every head meanwhile', () => {
    strip({ pending: 'b' });
    expect(head('乙').hasAttribute('data-pending')).toBe(true);
    expect(head('甲').hasAttribute('data-pending')).toBe(false);
    expect(['甲', '乙', '丙'].map((n) => isDisabled(head(n)))).toEqual([true, true, true]);
    expect(head('丙').title).toBe('正在切换');
  });

  it('blocks a switch while she is not running or a pack imports, unless no one is chosen yet', () => {
    const { unmount } = strip({ offline: true });
    expect([isDisabled(head('甲')), isDisabled(head('乙'))]).toEqual([false, true]);
    expect(head('乙').title).toBe('角色未运行');
    unmount();
    const choosing = strip({ offline: true, current: '' });
    expect(isDisabled(head('乙'))).toBe(false);
    expect(head('乙').title).toBe('切换到 乙');
    choosing.unmount();
    strip({ importing: true });
    expect([isDisabled(head('甲')), isDisabled(head('乙'))]).toEqual([false, true]);
    expect(head('乙').title).toBe('导入中');
    expect(head('甲').title).toBe('甲 │ 当前');
  });

  it('greys a damaged pack and keeps it from being picked', () => {
    strip({ heads: [...HEADS, { id: 'd', name: '丁', damaged: true }] });
    expect(isDisabled(head('丁'))).toBe(true);
    expect(head('丁').hasAttribute('data-damaged')).toBe(true);
  });

  it('steps with Q and E when keys is on, skipping heads that cannot be picked, and not while typing', () => {
    const onPick = vi.fn();
    render(
      <>
        <input aria-label="输入" />
        <HeadStrip label="角色" keys heads={[...HEADS, { id: 'd', name: '丁', damaged: true }]} current="c" onPick={onPick} />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onPick).toHaveBeenLastCalledWith('a');
    fireEvent.keyDown(document.body, { key: 'Q' });
    expect(onPick).toHaveBeenLastCalledWith('b');
    fireEvent.keyDown(screen.getByRole('textbox', { name: '输入' }), { key: 'e' });
    fireEvent.keyDown(document.body, { key: 'e', metaKey: true });
    expect(onPick).toHaveBeenCalledTimes(2);
  });

  it('leaves Q and E alone without keys', () => {
    const onPick = vi.fn();
    strip({ onPick });
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('hangs the formation mark on the head in use only', () => {
    strip();
    expect(head('甲').querySelector('[data-mark="in-use"]')).not.toBeNull();
    expect(head('乙').querySelector('[data-mark="in-use"]')).toBeNull();
  });

  it('ends with an add slot when given one, and reports a right click', () => {
    const onAdd = vi.fn();
    const onMenu = vi.fn();
    strip({ add: { label: '导入角色包', onClick: onAdd }, onMenu });
    fireEvent.click(screen.getByRole('button', { name: '导入角色包' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
    fireEvent.contextMenu(head('乙'), { clientX: 10, clientY: 20 });
    expect(onMenu).toHaveBeenCalledWith('b', { x: 10, y: 20 });
  });
});
