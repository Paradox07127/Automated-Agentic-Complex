// 设置's load bars: the fill is yellow (偏高) at 75 % and up, green (正常) below, read from supervisor.usage.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { LoadStrip } from '../../src/pages/settings/LoadStrip';

beforeEach(() => {
  // The settings mockup's readings: the GPU 78 % busy, 46 % of the memory in use.
  location.hash = '#/settings?board=1';
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  location.hash = '';
});

describe('LoadStrip', () => {
  it('fills a bar in the normal colour only while its reading is 正常', async () => {
    render(<LoadStrip />);
    await waitFor(() => expect(screen.getByRole('meter', { name: '显卡负载' }).getAttribute('aria-valuenow')).toBe('78'));
    expect(screen.getByRole('meter', { name: '显卡负载' }).hasAttribute('data-ok')).toBe(false);
    expect(screen.getByRole('meter', { name: '内存占用' }).hasAttribute('data-ok')).toBe(true);
  });
});
