// 提示队列：新的撤销提示替换旧的，不会堆成两个「撤销」。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../src/i18n';
import { toast, ToastHost } from '../../src/shell/toast';
import { Toast } from '../../src/ui/Toast';

afterEach(cleanup);

describe('toast queue', () => {
  it('a new 撤销 toast replaces the older one; other toasts stay', () => {
    render(<ToastHost />);
    act(() => {
      toast('已重新读取');
      toast('已更改「静音」', { action: { label: '撤销', onClick: () => {} } });
      toast('已更改「录屏时隐藏角色」', { action: { label: '撤销', onClick: () => {} } });
    });
    expect(screen.getAllByRole('button', { name: '撤销' })).toHaveLength(1);
    expect(screen.queryByText('已更改「静音」')).toBeNull();
    expect(screen.getByText('已更改「录屏时隐藏角色」')).toBeTruthy();
    expect(screen.getByText('已重新读取')).toBeTruthy();
  });

  it('a 撤销 toast pushed after a language switch still replaces the older one', async () => {
    render(<ToastHost />);
    try {
      act(() => toast('已更改「静音」', { action: { label: i18n.t('common:actions.undo'), onClick: () => {} } }));
      await act(() => i18n.changeLanguage('en'));
      act(() => toast('Changed “Hide character while recording”', { action: { label: i18n.t('common:actions.undo'), onClick: () => {} } }));
      expect(screen.queryByText('已更改「静音」')).toBeNull();
      expect(screen.getByText('Changed “Hide character while recording”')).toBeTruthy();
      expect(screen.getAllByRole('button', { name: i18n.t('common:actions.undo') })).toHaveLength(1);
      expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('an action runs once, however often it is pressed while the toast leaves', () => {
    const onClick = vi.fn();
    render(<Toast message="已暂停" action={{ label: '继续', onClick }} />);
    const button = screen.getByRole('button', { name: '继续' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').hasAttribute('inert')).toBe(true);
  });

  it('a toast carrying a service error stays until closed; a one-line toast leaves after its hold', () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      render(<Toast message={'无法连接服务\nconnection refused'} onClose={onClose} />);
      render(<Toast message="已重新读取" />);
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText(/connection refused/)).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByText('已重新读取')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: i18n.t('common:actions.close') }));
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByText(/connection refused/)).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
