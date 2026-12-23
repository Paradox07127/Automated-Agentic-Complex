import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewPlacement } from '../../src/bridge';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { Stage } from '../../src/pages/character/Stage';

const RECT = { x: 40, y: 120, width: 600, height: 360, top: 120, left: 40, right: 640, bottom: 480, toJSON: () => ({}) } as DOMRect;
const ZERO = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;

beforeEach(() => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  show = vi.fn(async (_at: PreviewPlacement) => true);
  window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show } } };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.dataset.previewStage !== undefined || this.dataset.previewLayer !== undefined ? RECT : ZERO;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const noop = () => {};
const qc = createQueryClient();
const stage = (
  <QueryClientProvider client={qc}>
    <div data-preview-layer="" />
    <Stage mode="overview" name="" activity={null} offline={false} backoff={null} onRestart={noop} sw={{ phase: 'idle' }} currentName="示例乙" onRetry={noop} onDismiss={noop} characterId="si" />
  </QueryClientProvider>
);

describe('Stage before her renderer connects', () => {
  it('asks for the preview again once her renderer says hello, and drops the not-connected notice', async () => {
    const bridge = window.agenticComplex!;
    const first = await bridge.app.runtime();
    const at = (shown: string | null): RuntimeSnapshot => ({ ...first, character: { ...first.character, shown } });
    let push: (s: RuntimeSnapshot) => void = noop;
    window.agenticComplex = { ...bridge, app: { ...bridge.app, runtime: async () => at(null), onRuntime: (cb) => ((push = cb), noop) } };
    show.mockRejectedValueOnce(Object.assign(new Error('no character on the avatar yet'), { code: 'not_connected' }));
    const { container } = render(stage);
    await waitFor(() => expect(container.querySelector('[data-stub="ErrorNotice"]')).not.toBeNull());
    expect(show).toHaveBeenCalledTimes(1);
    act(() => push(at('si')));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('[data-stub="ErrorNotice"]')).toBeNull());
  });
});
