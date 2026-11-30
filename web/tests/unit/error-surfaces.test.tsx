// Where the character page shows a failure: the preview's note and status line, the switch overlay and switch row, as an inline
// ErrorNotice (table reason, next step, code under 详情) beside the page's own retry and close.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import type { PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import * as ui from '../../src/ui';

const ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));
const row = (code: string) => ROW[code]!;
const noop = () => {};
const RECT = { x: 40, y: 120, width: 600, height: 360, top: 120, left: 40, right: 640, bottom: 480, toJSON: () => ({}) } as DOMRect;
const ZERO = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;

let bridge: AgenticComplexBridge;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-preview-stage') ? RECT : ZERO;
  });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const base: StageProps = { name: '示例乙', activity: null, offline: false, backoff: null, onRestart: noop, sw: { phase: 'idle' }, currentName: '示例乙', onRetry: noop, onDismiss: noop };
const notices = () => Array.from(document.querySelectorAll<HTMLElement>('[data-stub="ErrorNotice"]'));

describe('ui barrel', () => {
  it('exports ErrorNotice and its demos for the catalog', () => {
    expect(typeof ui.ErrorNotice).toBe('function');
    expect(ui.ErrorNoticeDemos.length).toBeGreaterThan(0);
  });
});

describe('preview failure', () => {
  it('detail: one status line under the stage with the table reason, whose 重试预览 shows again', async () => {
    const show = vi.fn((_: PreviewPlacement) => Promise.reject({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' }));
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide: async () => {} } } };
    render(<Stage {...base} mode="detail" characterId="si" />);
    const line = await screen.findByText(new RegExp(row('preview_first_frame_timeout').user_reason));
    expect(line.closest('[role="status"]')).not.toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试预览' })));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
  });
  for (const mode of ['overview'] as const) {
    it(`${mode}: an inline notice with the table reason and the code, whose 重试 shows again`, async () => {
      const show = vi.fn((_: PreviewPlacement) => Promise.reject({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' }));
      window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide: async () => {} } } };
      render(<Stage {...base} mode={mode} characterId="si" />);
      await waitFor(() => expect(notices().length).toBeGreaterThan(0));
      const box = notices()[0]!;
      expect(box.hasAttribute('data-inline')).toBe(true);
      expect(box.textContent).toContain(row('preview_first_frame_timeout').user_reason);
      expect(box.textContent).toContain('代码 preview_first_frame_timeout');
      await act(async () => fireEvent.click(within(box).getByRole('button', { name: '重试' })));
      await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    });
  }
});

describe('switch failure', () => {
  const failed: StageProps['sw'] = {
    phase: 'failed',
    target: { id: 'cedar', name: '示例丙', en: 'CEDAR', active: false } as never,
    stage: 1,
    reason: 'x',
    failure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin' },
    component: 'renderer',
  };
  for (const mode of ['overview', 'detail'] as const) {
    it(`${mode}: an inline notice in place of the reason line, with one 重试 and one 关闭`, () => {
      render(<Stage {...base} mode={mode} sw={failed} />);
      const alert = screen.getByRole('alert');
      const box = within(alert).getByText(row('pack_frame_missing').user_reason).closest('[data-stub="ErrorNotice"]') as HTMLElement;
      expect(box).toBeTruthy();
      expect(box.textContent).toContain('代码 pack_frame_missing');
      expect(alert.textContent).not.toContain('■ x');
      expect(within(alert).getAllByRole('button', { name: '重试' })).toHaveLength(1);
      expect(within(alert).getAllByRole('button', { name: '关闭' })).toHaveLength(1);
    });
  }
});
