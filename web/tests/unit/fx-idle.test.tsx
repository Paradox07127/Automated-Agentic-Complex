import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinClock } from '../../src/bridge/clock';
import { gameClips, type GameClip } from '../../src/design/gameClips.generated';
import { Counters } from '../../src/pages/home/Cards';
import { Sway } from '../../src/pages/home/watchMotion';
import { useClock } from '../../src/pages/character/useMotions';
import { MODAL_ROOT_ID } from '../../src/ui';
import { useGameClip } from '../../src/ui/fx/useGameClip';
import { useClipHover } from '../../src/ui/game/WatchKey';
import { StillReading } from '../../src/ui/PageIssues';
import { useCountdown } from '../../src/ui/useCountdown';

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

const T0 = Date.UTC(2026, 10, 1);
const MOTION = { t0: T0, ms: 60_000 };
const Left = () => useCountdown(600);
const Played = () => useClock(MOTION);

it.each([
  ['the seconds left', <Left />, '600', '570'],
  ['how far a motion is', <Played />, '0', '0.5'],
  ['the seconds a read has taken', <StillReading what="任务" since={T0} />, '仍在读取任务 │ 已等待 0 秒', '仍在读取任务 │ 已等待 30 秒'],
])('a hidden page does not count %s, and is right as it shows', (_, counter, first, later) => {
  vi.useFakeTimers({ now: T0 });
  try {
    const { container } = render(counter);
    expect(container.textContent).toBe(first);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(vi.getTimerCount()).toBe(0);
    act(() => void vi.advanceTimersByTime(30_000));
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(container.textContent).toBe(later);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('a clicked key goes down once when the pointer leaves, not again when it loses the focus', () => {
  const clip = gameClips.keyboardBtnHover;
  function Key() {
    return (
      <button type="button" {...useClipHover<HTMLButtonElement>(clip)}>
        <ClipNodes clip={clip} />
      </button>
    );
  }
  render(<Key />);
  const key = screen.getByRole('button');
  fireEvent.pointerEnter(key);
  fireEvent.pointerDown(key);
  act(() => key.focus());
  fireEvent.pointerUp(key);
  fireEvent.pointerLeave(key);
  const play = vi.spyOn(FakeAnimation.prototype, 'play');
  act(() => key.blur());
  expect(play).not.toHaveBeenCalled();
});

describe("Home's clock", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.getElementById(MODAL_ROOT_ID)?.remove();
  });

  const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const open = async () => {
    const router = createRouter({ routeTree: createRootRoute({ component: () => <Counters box={{ left: 0, top: 0, width: 200, height: 24 }} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) });
    await router.load();
    const start = new Date(2026, 9, 29, 14, 32, 10);
    vi.useFakeTimers({ now: start });
    pinClock(start.getTime());
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { container } = render(<RouterProvider router={router} />);
    return { focus, shown: () => container.querySelector('time')!.getAttribute('aria-label') };
  };

  it('keeps only the minute while another window has the focus, and shows the second again on return', async () => {
    const { focus, shown } = await open();
    pass(2000);
    expect(shown()).toBe('14:32:12');
    focus.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('blur')));
    pass(30_000);
    expect(shown()).toBe('14:32:12');
    pass(18_000);
    expect(shown()).toBe('14:33:00');
    pass(25_000);
    expect(shown()).toBe('14:33:00');
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(shown()).toBe('14:33:25');
    pass(1000);
    expect(shown()).toBe('14:33:26');
  });

  it('stops the second while a dialog covers the page, and shows it again once the dialog closes', async () => {
    const root = document.createElement('div');
    root.id = MODAL_ROOT_ID;
    document.body.append(root);
    const { shown } = await open();
    const scrim = document.createElement('div');
    scrim.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    await act(async () => root.append(scrim));
    pass(5000);
    expect(shown()).toBe('14:32:10');
    await act(async () => scrim.remove());
    expect(shown()).toBe('14:32:15');
    pass(1000);
    expect(shown()).toBe('14:32:16');
  });
});
