import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gameClips, type GameClip } from '../../src/design/gameClips.generated';
import { Sway } from '../../src/pages/home/watchMotion';
import { useGameClip } from '../../src/ui/fx/useGameClip';

// jsdom has no Web Animations: a small stand-in records every animation the kit starts.
class FakeAnimation {
  playState: AnimationPlayState = 'running';
  playbackRate = 1;
  currentTime: number | null = 0;
  readonly finished: Promise<FakeAnimation>;
  readonly iterations: number;
  readonly effect: { target: Element };
  private readonly live: Set<FakeAnimation>;
  private settle!: { resolve: (a: FakeAnimation) => void; reject: (e: unknown) => void };
  constructor(target: Element, iterations: number, registry: Set<FakeAnimation>) {
    this.effect = { target };
    this.iterations = iterations;
    this.live = registry;
    this.finished = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.finished.catch(() => undefined);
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
  commitStyles() {}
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
    checkVisibility: () => true,
    animate(this: Element, _kf: Keyframe[], opts: KeyframeAnimationOptions) {
      const a = new FakeAnimation(this, opts.iterations ?? 1, live);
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
  delete (Element.prototype as Partial<Element>).checkVisibility;
  delete (document as Partial<Document>).getAnimations;
  document.documentElement.removeAttribute('data-reduce-motion');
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

function Entrance() {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsSideIn, ref, { autoplay: true });
  return (
    <div ref={ref}>
      <ClipNodes clip={gameClips.snsSideIn} />
    </div>
  );
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe('useGameClip', () => {
  it('an entrance leaves no animation on its nodes once it ends', async () => {
    render(<Entrance />);
    expect(live.size).toBeGreaterThan(0);
    for (const a of [...live]) a.finish();
    await settle();
    expect(live.size).toBe(0);
  });

  it('a loop stops while the document is hidden or its caller pauses it, and goes on after', async () => {
    const { rerender } = render(<Watch on />);
    await settle();
    const loops = [...live];
    expect(loops.length).toBeGreaterThan(0);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(loops.every((a) => a.playState === 'paused')).toBe(true);
    rerender(<Watch on={false} />);
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(loops.every((a) => a.playState === 'paused')).toBe(true);
    rerender(<Watch on />);
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
  });

  it('resumes the visible watch after Reduce Motion, unless the window lost focus', async () => {
    const running = () => document.getAnimations().some((a) => a.playState === 'running');
    const reduce = async (on: boolean) => {
      document.documentElement.toggleAttribute('data-reduce-motion', on);
      await settle();
    };
    const { rerender } = render(<Watch on />);
    expect(running()).toBe(true);
    await reduce(true);
    expect(running()).toBe(false);
    await reduce(false);
    expect(running()).toBe(true);
    await reduce(true);
    rerender(<Watch on={false} />);
    await reduce(false);
    expect(running()).toBe(false);
  });
});
