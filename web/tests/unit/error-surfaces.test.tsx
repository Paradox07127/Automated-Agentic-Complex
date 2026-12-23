import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import type { PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import { WithQuery } from './withQuery';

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
    return this.hasAttribute('data-preview-stage') || this.hasAttribute('data-preview-layer') ? RECT : ZERO;
  });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const base: StageProps = { mode: 'detail', name: '示例乙', activity: null, offline: false, backoff: null, onRestart: noop, sw: { phase: 'idle' }, currentName: '示例乙', onRetry: noop, onDismiss: noop };

describe('preview failure', () => {
  it('detail: one status line under the stage with the table reason, whose 重试预览 shows again', async () => {
    const show = vi.fn((_: PreviewPlacement) => Promise.reject({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' }));
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide: async () => {} } } };
    render(<><div data-preview-layer="" /><Stage {...base} mode="detail" characterId="si" /></>, { wrapper: WithQuery });
    const line = await screen.findByText(new RegExp(row('preview_first_frame_timeout').user_reason));
    expect(line.closest('[role="status"]')).not.toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试预览' })));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
  });
});
