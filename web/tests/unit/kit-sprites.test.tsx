// The game's UI sprites under game-ui/kit/ of the page's origin: html[data-kit] once a sprite loads inside the app, none
// otherwise; RoundKey, the first piece that lays one of them.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoundKey } from '../../src/ui/game';
import { kitUrl, loadKit } from '../../src/ui/kit/sprites';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
  delete document.documentElement.dataset.kit;
});

describe('kit sprites', () => {
  it('builds a sprite URL under game-ui/kit/ of the page origin', () => {
    expect(kitUrl('btn_common_return_shadeless')).toBe('http://localhost:3000/game-ui/kit/btn_common_return_shadeless.png');
  });

  it('asks nothing outside the app, where a missing file would log an error', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await loadKit();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.kit).toBeUndefined();
  });
});

describe('RoundKey', () => {
  it('names a back key and a close key by their label and answers a click', () => {
    const back = vi.fn();
    const close = vi.fn();
    render(
      <>
        <RoundKey kind="back" label="返回" onClick={back} />
        <RoundKey kind="close" label="关闭" size={32} onClick={close} />
      </>,
    );
    const backKey = screen.getByRole('button', { name: '返回' });
    const closeKey = screen.getByRole('button', { name: '关闭' });
    expect(backKey.getAttribute('title')).toBe('返回');
    expect(closeKey.getAttribute('title')).toBe('关闭');
    expect([backKey.dataset.kind, backKey.dataset.size]).toEqual(['back', '40']);
    expect([closeKey.dataset.kind, closeKey.dataset.size]).toEqual(['close', '32']);
    fireEvent.click(backKey);
    expect([back.mock.calls.length, close.mock.calls.length]).toEqual([1, 0]);
    fireEvent.click(closeKey);
    expect([back.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
  });
});
