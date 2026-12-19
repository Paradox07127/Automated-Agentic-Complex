// Game sprites as icons in the rail, the panel tabs and the settings tabs; the head strip's add slot; ··· menus on MoreKey.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { GameTabs, HeadStrip, MoreMenu, RailCell } from '../../src/ui/game';
import { Tabs } from '../../src/ui';

afterEach(cleanup);

const glyphs = (el: Element) => [...el.querySelectorAll('[data-stub="KitGlyph"]')].map((g) => g.getAttribute('data-name'));

describe('game sprite icons', () => {
  it('RailCell draws its sprite', () => {
    render(<RailCell label="总览" icon="charinfo_icon" />);
    expect(glyphs(screen.getByRole('button', { name: '总览' }))).toEqual(['charinfo_icon']);
  });

  it('GameTabs and Tabs draw a sprite name as the game icon and a line icon name as before', () => {
    render(
      <>
        <GameTabs label="g" value="a" tabs={[{ id: 'a', label: '语音记录', icon: 'icon_profile_voice_2' }, { id: 'b', label: '声线', icon: 'mic' }]} />
        <Tabs label="s" value="a" keys={false} tabs={[{ id: 'a', label: '通用', icon: 'ui_main_menu_option_btn' }, { id: 'b', label: '旧', icon: 'settings' }]} />
      </>,
    );
    expect(glyphs(screen.getByRole('tab', { name: '语音记录' }))).toEqual(['icon_profile_voice_2']);
    expect(glyphs(screen.getByRole('tab', { name: '声线' }))).toEqual([]);
    expect(glyphs(screen.getByRole('tab', { name: '通用' }))).toEqual(['ui_main_menu_option_btn']);
    expect(glyphs(screen.getByRole('tab', { name: '旧' }))).toEqual([]);
  });
});

describe('HeadStrip', () => {
  it('writes the add slot as a 「+」', () => {
    render(<HeadStrip label="角色" heads={[{ id: 'a', name: '祀' }]} current="a" onPick={() => undefined} add={{ label: '导入角色包', onClick: () => undefined }} />);
    expect(screen.getByRole('button', { name: '导入角色包' }).textContent).toBe('+');
  });
});

describe('MoreMenu', () => {
  it('is a MoreKey that opens its menu under it', () => {
    render(<MoreMenu label="这个角色包" items={[{ kind: 'item', label: '导出' }]} />);
    const key = screen.getByRole('button', { name: '这个角色包' });
    expect(key.closest('[data-stub="MoreKey"]')).not.toBeNull();
    expect(key.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(key);
    expect(key.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menuitem', { name: '导出' })).toBeTruthy();
  });
});
