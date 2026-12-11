// 角色加载失败的通知条：前往诊断只在开发者模式里出现。
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { setDevMode } from '../../src/shell/devMode';
import { AvatarLoadingStackCard, type AvatarLoadingStackCardProps } from '../../src/surfaces/stack/cards/AvatarLoadingStackCard';

afterEach(() => {
  cleanup();
  setDevMode(true);
});

const card = { kind: 'notice', variant: 'loading', id: 'avatar-loading', title: '角色没有载入' } as AvatarLoadingStackCardProps['card'];

describe('AvatarLoadingStackCard', () => {
  it('offers 前往诊断 in 开发者模式 and not without it', () => {
    render(<AvatarLoadingStackCard card={card} act={() => {}} />);
    expect(screen.getByRole('button', { name: '前往诊断' })).toBeTruthy();
    cleanup();
    setDevMode(false);
    render(<AvatarLoadingStackCard card={card} act={() => {}} />);
    expect(screen.queryByRole('button', { name: '前往诊断' })).toBeNull();
    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy();
  });
});
