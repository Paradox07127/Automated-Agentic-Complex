import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { AnnotateRoot } from '../../src/surfaces/desktop/AnnotateRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('takes no click while she acts, where her own pointer stands on the control', async () => {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  const rect = { x: 100, y: 100, width: 200, height: 40 };
  let push!: Parameters<typeof bridge.annotate.onState>[0];
  vi.spyOn(bridge.annotate, 'onState').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  const regions = vi.spyOn(bridge.window, 'setInteractiveRegions');
  window.agenticComplex = bridge;
  render(<AnnotateRoot />);
  const note = { id: 'n', kind: 'box' as const, rect, drawMs: 300 };
  act(() => push({ annotations: [note, { id: 'a', kind: 'box', rect, drawMs: 300, act: true }] }));
  fireEvent.mouseMove(window, { clientX: 298, clientY: 102 });
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  expect(regions.mock.calls.at(-1)![0]).toEqual([]);
  act(() => push({ annotations: [note] }));
  await act(async () => {});
  expect(regions.mock.calls.at(-1)![0]).toHaveLength(1);
});

it('lets every click through but the one on the close button, which shows over an annotation and takes that one away', async () => {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  const rect = { x: 100, y: 100, width: 200, height: 40 };
  vi.spyOn(bridge.annotate, 'onState').mockImplementation((cb) => {
    cb({ annotations: [{ id: 'b', kind: 'box', rect, drawMs: 300 }, { id: 'r', kind: 'ring', rect: { ...rect, y: 200 }, drawMs: 300 }] });
    return () => {};
  });
  const dismiss = vi.spyOn(bridge.annotate, 'dismiss');
  const regions = vi.spyOn(bridge.window, 'setInteractiveRegions');
  window.agenticComplex = bridge;
  render(<AnnotateRoot />);
  const at = async (clientX: number, clientY: number) => {
    fireEvent.mouseMove(window, { clientX, clientY });
    await act(async () => {});
    return regions.mock.calls.at(-1)![0];
  };
  expect(await at(150, 210)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭标注' }));
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('r');
  expect(await at(900, 50)).toEqual([]);
  expect(screen.queryByRole('button')).toBeNull();
});
