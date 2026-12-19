// 设置 › 角色与桌面: a choice of two or three is a segment 120 / 220 wide; labels that do not fit their share widen it to the longest label.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { gameControl } from '../../src/pages/character/settings';
import type { SchemaRow } from '../../src/pages/settings/native';

afterEach(cleanup);

const choice = (label: string, options: string[]) =>
  ({ id: `x.${label}`, label, kind: 'select', options: options.map((o, i) => ({ value: String(i), label: o })), default: '0' }) as SchemaRow;
const width = (label: string) => screen.getByRole('radiogroup', { name: label }).style.width;

describe('gameControl segments', () => {
  it('keeps the 120 track when each label fits its half', () => {
    render(<>{gameControl(choice('展示方式', ['全身', '半身']), '0', false, async () => true)}</>);
    expect(width('展示方式')).toBe('120px');
  });

  it('sizes the track to the labels when one is too long for its half', () => {
    render(
      <>
        {gameControl(choice('活动模式', ['原地停驻', '自由活动']), '0', false, async () => true)}
        {gameControl(choice('点击角色', ['角色互动', '打开快速输入']), '0', false, async () => true)}
        {gameControl(choice('Activity', ['Stay put', 'Roam']), '0', false, async () => true)}
      </>,
    );
    expect([width('活动模式'), width('点击角色'), width('Activity')]).toEqual(['auto', 'auto', 'auto']);
  });
});
