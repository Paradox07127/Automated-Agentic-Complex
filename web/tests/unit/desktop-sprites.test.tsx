// The desktop overlay's game sprites (board 50-desktop: the status column and the hover rows), each over the line icon it had
// before, which stays drawn where the game's sprites are missing.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { OptionStack, StatusMark } from '../../src/ui/game';
import { dockItems } from '../../src/surfaces/desktop/DockRoot';

afterEach(cleanup);

const glyph = (el: Element) => {
  const g = el.querySelector('[data-stub="KitGlyph"]') as HTMLElement | null;
  return g && { name: g.dataset.name, w: g.style.width, h: g.style.height, plain: g.querySelector('svg')?.getAttribute('data-shape') ?? g.querySelector('svg')?.getAttribute('data-icon') };
};

describe('StatusMark', () => {
  it('draws waiting, quiet and muted with the column sprites over their own shapes', () => {
    render(
      <>
        <StatusMark shape="waiting" label="等你处理" />
        <StatusMark shape="quiet" label="免打扰" />
        <StatusMark shape="muted" label="已静音" />
        <StatusMark shape="error" label="出错" />
      </>,
    );
    expect(glyph(screen.getByRole('img', { name: '等你处理' }))).toEqual({ name: 'mission', w: '18px', h: '18px', plain: 'waiting' });
    expect(glyph(screen.getByRole('img', { name: '免打扰' }))).toEqual({ name: 'icon_hide', w: '20px', h: '20px', plain: 'quiet' });
    expect(glyph(screen.getByRole('img', { name: '已静音' }))).toEqual({ name: 'icon_profile_voice', w: '18px', h: '18px', plain: 'muted' });
    expect(glyph(screen.getByRole('img', { name: '出错' }))).toBeNull();
  });
});

describe('OptionStack', () => {
  it('takes a sprite name for a row, at the board size, over the line icon the row had', () => {
    render(
      <OptionStack
        items={[
          { id: 'say', label: '说', icon: 'sns_icon_chat' },
          { id: 'talk', label: '按住', icon: 'icon_profile_voice' },
          { id: 'look', label: '看', icon: 'icon_settings_video' },
          { id: 'plain', label: '线', icon: 'eye' },
        ]}
        onPick={() => undefined}
      />,
    );
    const row = (name: string) => screen.getByRole('button', { name });
    expect(glyph(row('说'))).toEqual({ name: 'sns_icon_chat', w: '22px', h: '22px', plain: 'bolt' });
    expect(glyph(row('按住'))).toEqual({ name: 'icon_profile_voice', w: '30px', h: '32px', plain: 'mic' });
    expect(glyph(row('看'))).toEqual({ name: 'icon_settings_video', w: '20px', h: '20px', plain: 'look' });
    expect(glyph(row('线'))).toBeNull();
    expect(row('线').querySelector('svg')?.getAttribute('data-icon')).toBe('eye');
  });

  it('is handed the sprites by the hover rows', () => {
    expect(dockItems(null, null, null).map((i) => i.icon)).toEqual(['sns_icon_chat', 'icon_profile_voice', 'icon_settings_video']);
  });
});
