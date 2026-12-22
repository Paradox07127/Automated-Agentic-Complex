import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterEntry } from '../../src/bridge';
import { CharKeys, HeadStrip as CharacterHeadStrip, type HeadStripProps as CharacterHeadStripProps } from '../../src/pages/character/HeadStrip';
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

  it('as tabs, steps past a damaged head and keeps a Tab stop when the first head is damaged', () => {
    const onPick = vi.fn();
    const heads = [HEADS[0]!, { ...HEADS[1]!, damaged: true }, HEADS[2]!];
    const { unmount } = strip({ tabs: true, onPick, heads });
    fireEvent.keyDown(screen.getAllByRole('tab')[0]!, { key: 'ArrowRight' });
    expect(onPick).toHaveBeenLastCalledWith('c');
    unmount();
    strip({ tabs: true, current: '', heads: [{ ...HEADS[0]!, damaged: true }, HEADS[1]!, HEADS[2]!] });
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });
});

describe('the character page header', () => {
  const ROSTER: CharacterEntry[] = [
    { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: true, appearances: [] },
  ];
  const page = (p: Partial<CharacterHeadStripProps> = {}) =>
    render(<CharacterHeadStrip roster={ROSTER} current="si" pending={null} offline={false} importing={false} onPick={() => {}} onImport={() => {}} onExport={() => {}} onRemove={() => {}} {...p} />);
  const item = (name: string) => screen.getByRole('menuitem', { name: new RegExp(`^${name}`) });

  it('holds export and remove while the roster is read again, saying why', () => {
    page({ rereading: true });
    fireEvent.contextMenu(head('示例甲'), { clientX: 10, clientY: 20 });
    for (const name of ['导出', '卸载']) {
      expect(isDisabled(item(name))).toBe(true);
      expect(item(name).title).toBe('正在重新读取…');
    }
    expect(isDisabled(screen.getByRole('button', { name: '导入角色…' }))).toBe(true);
  });

  it('says on a head, in its menu and in 全部角色 why she cannot be switched to', () => {
    const says = (p: Partial<CharacterHeadStripProps>) => {
      const ui = page(p);
      const strip = head('示例甲');
      fireEvent.contextMenu(strip, { clientX: 10, clientY: 20 });
      const out = [strip.title, isDisabled(strip), item('切换到 示例甲').title, isDisabled(item('切换到 示例甲'))];
      ui.unmount();
      return out;
    };
    expect(says({})).toEqual(['切换到 示例甲', false, '', false]);
    expect(says({ offline: true })).toEqual(['角色未运行', true, '角色未运行', true]);
    expect(says({ importing: true })).toEqual(['导入中', true, '导入中', true]);
    expect(says({ pending: 'voice_a' })).toEqual(['正在切换', true, '正在切换', true]);
    page({ offline: true, current: '' });
    expect([head('示例甲').title, isDisabled(head('示例甲'))]).toEqual(['切换到 示例甲', false]);
    cleanup();
    page();
    expect(head('示例乙').title).toBe('示例乙 │ 当前');
    cleanup();
    const roster = [...ROSTER, { id: 'bad', name: '示例丙', en: 'BAD', active: false, voice: false, appearances: [], damaged: true }];
    render(<CharKeys roster={roster} current="si" pending={null} offline={false} importing={false} onPick={() => {}} onManage={() => {}} bare={false} onBare={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '全部角色' }));
    const card = screen.getByRole('button', { name: '示例丙' });
    expect([card.title, isDisabled(card)]).toEqual(['角色包损坏，可重新导入修复', true]);
    expect(screen.getByRole('button', { name: '示例乙' }).title).toBe('示例乙 │ 当前');
  });
});
