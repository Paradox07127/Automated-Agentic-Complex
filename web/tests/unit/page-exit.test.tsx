// Leaving a page: its out clip starts in the frame that first draws the next page, every track at the same time, and the
// copy goes when the clip ends.
import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gameClips } from '../../src/design/gameClips.generated';
import { PageExit } from '../../src/shell/pageExit';

interface Run {
  startTime: number | null;
  options: KeyframeAnimationOptions;
  end: () => void;
}

let runs: Run[] = [];
let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  runs = [];
  frames = [];
  Element.prototype.animate = function (_frames: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
    let end = () => {};
    const run = { startTime: null, options: options as KeyframeAnimationOptions, finished: new Promise((r) => (end = () => r(undefined))), cancel() {}, end: () => end() };
    runs.push(run);
    return run as unknown as Animation;
  };
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
});
afterEach(() => {
  cleanup();
  delete (Element.prototype as { animate?: unknown }).animate;
  vi.restoreAllMocks();
});

function Box({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null);
  return (
    <div ref={host} data-testid="box">
      <PageExit host={host} id={id}>
        <div data-page={id}>
          <span data-g="activity" />
          <span data-g="back" />
        </div>
      </PageExit>
    </div>
  );
}

it('starts every track of the out clip in the next frame and drops the copy when the clip ends', async () => {
  const ui = render(<Box id="home" />);
  ui.rerender(<Box id="chat" />);
  const copy = ui.getByTestId('box').querySelector('[data-page-exit="home"]');
  expect(copy).not.toBeNull();
  expect(runs.length).toBeGreaterThan(1);
  expect(runs.every((r) => r.options.duration === gameClips.watchOut.duration)).toBe(true);
  act(() => frames.splice(0).forEach((f) => f(1234)));
  expect(runs.map((r) => r.startTime)).toEqual(runs.map(() => 1234));
  runs.slice(1).forEach((r) => r.end());
  await act(async () => {});
  expect(copy!.isConnected).toBe(true);
  runs[0]!.end();
  await act(async () => {});
  expect(copy!.isConnected).toBe(false);
});
