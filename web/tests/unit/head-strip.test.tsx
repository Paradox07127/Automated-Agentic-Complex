import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterEntry } from '../../src/bridge';
import { HeadStrip as CharacterHeadStrip } from '../../src/pages/character/HeadStrip';
import { HeadStrip, type HeadStripProps } from '../../src/ui/game';
import { isDisabled } from './dom';

afterEach(cleanup);

const HEADS: HeadStripProps['heads'] = [
  { id: 'a', name: '甲', inUse: true },
  { id: 'b', name: '乙' },
  { id: 'c', name: '丙' },
];

const head = (name: string) => screen.getByRole('button', { name });

describe('HeadStrip', () => {
  it.each([{ pending: 'b' }, { offline: true }, { importing: true }])('picks no one with %o', (busy) => {
    const onPick = vi.fn();
    render(<HeadStrip label="角色" heads={HEADS} current="a" onPick={onPick} {...busy} />);
    fireEvent.click(head('丙'));
    expect(onPick).not.toHaveBeenCalled();
  });

  it('a drag along the row picks no one, a click does', () => {
    const onPick = vi.fn();
    render(<HeadStrip label="角色" heads={HEADS} current="a" onPick={onPick} />);
    Object.defineProperties(screen.getByRole('group', { name: '角色' }), { scrollWidth: { value: 900 }, clientWidth: { value: 300 } });
    fireEvent.pointerDown(head('乙'), { button: 0, pointerId: 1, clientX: 200 });
    fireEvent.pointerMove(head('乙'), { buttons: 1, pointerId: 1, clientX: 120 });
    fireEvent.pointerUp(head('乙'), { pointerId: 1, clientX: 120 });
    fireEvent.click(head('乙'));
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(head('乙'));
    expect(onPick).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('a press released outside the row drags nothing when the pointer comes back', () => {
    const onPick = vi.fn();
    render(<HeadStrip label="角色" heads={HEADS} current="a" onPick={onPick} />);
    Object.defineProperties(screen.getByRole('group', { name: '角色' }), { scrollWidth: { value: 900 }, clientWidth: { value: 300 } });
    fireEvent.pointerDown(head('乙'), { button: 0, buttons: 1, pointerId: 1, clientX: 200 });
    fireEvent.pointerMove(head('乙'), { buttons: 0, pointerId: 1, clientX: 120 });
    fireEvent.click(head('乙'));
    expect(onPick).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('Tab reaches the row when the character in use is damaged', () => {
    render(<HeadStrip label="角色" heads={[{ id: 'a', name: '甲', damaged: true }, { id: 'b', name: '乙' }]} current="a" onPick={() => {}} tabs />);
    expect(screen.getAllByRole('tab').filter((t) => t.tabIndex === 0 && !isDisabled(t)).map((t) => t.getAttribute('aria-label'))).toEqual(['乙']);
  });
});

describe('the character page header', () => {
  const ROSTER: CharacterEntry[] = [
    { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: true, appearances: [] },
  ];
  const page = (p: Partial<ComponentProps<typeof CharacterHeadStrip>> = {}) =>
    render(<CharacterHeadStrip roster={ROSTER} current="si" pending={null} offline={false} importing={false} onPick={() => {}} onImport={() => {}} onExport={() => {}} onRemove={() => {}} {...p} />);
  const item = (name: string) => screen.getByRole('menuitem', { name: new RegExp(`^${name}`) });

  it('holds export and remove while an import runs, saying why', () => {
    page({ importing: true });
    fireEvent.contextMenu(head('示例甲'), { clientX: 10, clientY: 20 });
    for (const name of ['导出', '卸载']) {
      expect(isDisabled(item(name))).toBe(true);
      expect(item(name).title).toBe('导入中');
    }
    expect(isDisabled(screen.getByRole('button', { name: '导入角色' }))).toBe(true);
  });
});
