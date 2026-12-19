import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Menu, type MenuItem } from '../../src/ui';

afterEach(cleanup);

const reason = '已关闭：请在「功能」开启「语音」';

describe('an off menu item says its reason once', () => {
  it('with a description line, the reason is in its name and not repeated as a description', () => {
    const items: MenuItem[] = [{ kind: 'item', label: '语音', desc: '和她说话', off: reason }];
    render(<Menu label="页面" items={items} open />);
    const item = screen.getByRole('menuitem', { name: new RegExp(reason) });
    expect(item.hasAttribute('aria-description')).toBe(false);
  });

  it('without a description line, the reason stays its description', () => {
    const items: MenuItem[] = [{ kind: 'item', label: '语音', off: reason }];
    render(<Menu label="页面" items={items} open />);
    const item = screen.getByRole('menuitem', { name: '语音' });
    expect(item.getAttribute('aria-description')).toBe(reason);
  });
});
