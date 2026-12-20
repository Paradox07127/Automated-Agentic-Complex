import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gameClips, type GameClip } from '../../src/design/gameClips.generated';
import { Sway } from '../../src/pages/home/watchMotion';

// jsdom has no Web Animations: a small stand-in records every animation the kit starts.
class FakeAnimation {
  playState: AnimationPlayState = 'running';
  playbackRate = 1;
  currentTime: number | null = 0;
  readonly finished: Promise<FakeAnimation>;
  readonly iterations: number;
  private readonly live: Set<FakeAnimation>;
  private settle!: { resolve: (a: FakeAnimation) => void; reject: (e: unknown) => void };
  constructor(iterations: number, registry: Set<FakeAnimation>) {
    this.iterations = iterations;
    this.live = registry;
    this.finished = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.finished.catch(() => undefined);
  }
  get effect() {
    return { getComputedTiming: () => ({ iterations: this.iterations }) };
  }
  play() {
    if (this.playState !== 'finished') this.playState = 'running';
  }
  pause() {
    this.playState = 'paused';
  }
  finish() {
    if (this.iterations === Infinity) throw new DOMException('infinite', 'InvalidStateError');
    this.playState = 'finished';
    this.settle.resolve(this);
  }
  cancel() {
    this.playState = 'idle';
    this.live.delete(this);
    this.settle.reject(new DOMException('cancelled', 'AbortError'));
  }
}

const live = new Set<FakeAnimation>();

beforeEach(() => {
  live.clear();
  Object.assign(Element.prototype, {
    animate(this: Element, _kf: Keyframe[], opts: KeyframeAnimationOptions) {
      const a = new FakeAnimation(opts.iterations ?? 1, live);
      live.add(a);
      return a;
    },
  });
  Object.assign(document, { getAnimations: () => [...live] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).animate;
  delete (document as Partial<Document>).getAnimations;
  document.documentElement.classList.remove('still');
});

/** One node for each data-g key the clip drives. */
function ClipNodes({ clip }: { clip: GameClip }) {
  return [...new Set(clip.tracks.map((t) => t.key))].map((k) => <span key={k} data-g={k} />);
}

function Watch({ on }: { on: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref}>
      <ClipNodes clip={gameClips.watchLoop} />
      <Sway root={ref} on={on} />
    </div>
  );
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe('useGameClip', () => {
  it('pauses a loop while the document is hidden', async () => {
    render(<Watch on />);
    await settle();
    const loops = [...live];
    expect(loops.length).toBeGreaterThan(0);
    expect(loops.every((a) => a.iterations === Infinity)).toBe(true);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(loops.every((a) => a.playState === 'paused')).toBe(true);
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
  });

  it('keeps a loop its caller paused when the document is hidden and shown again', async () => {
    const { rerender } = render(<Watch on />);
    await settle();
    const loops = [...live];
    expect(loops.length).toBeGreaterThan(0);
    rerender(<Watch on={false} />);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(loops.every((a) => a.playState === 'paused')).toBe(true);
    rerender(<Watch on />);
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
  });
});
