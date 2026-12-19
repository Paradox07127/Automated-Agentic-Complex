import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uiCatalog } from '../fixtures/catalog/catalog';
import { gameClips, type GameClip } from '../../src/design/gameClips.generated';
import { useGameClip } from '../../src/ui';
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
const FX = ['Stage3D', 'GlowLayer', 'RadialFill', 'MaskSweep'];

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
  delete (Element.prototype as Partial<Element>).animate;
  delete (document as Partial<Document>).getAnimations;
  document.documentElement.classList.remove('still');
});

/** One node for each data-g key the clip drives. */
function ClipNodes({ clip }: { clip: GameClip }) {
  return [...new Set(clip.tracks.map((t) => t.key))].map((k) => <span key={k} data-g={k} />);
}

function WatchSampleForTest({ clip }: { clip: GameClip }) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(clip, ref, { autoplay: true });
  return (
    <div ref={ref}>
      <ClipNodes clip={clip} />
    </div>
  );
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

function finishEntrances() {
  for (const a of [...live]) if (a.iterations !== Infinity && a.playState === 'running') a.finish();
}

function mountAllDemos() {
  const entries = uiCatalog.filter((e) => FX.includes(e.name));
  expect(entries.map((e) => e.name).sort()).toEqual([...FX].sort());
  return render(
    <div>
      {entries.flatMap((e) => e.demos.map((d) => <e.component key={`${e.name}-${d.name}`} {...d.props} />))}
    </div>,
  );
}

describe('fx kit at rest', () => {
  it('leaves no infinite animation once the entrances end', async () => {
    mountAllDemos();
    await settle();
    expect(live.size).toBeGreaterThan(0);
    finishEntrances();
    await settle();
    const infinite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations === Infinity);
    expect(infinite).toEqual([]);
  });
});

describe('useGameClip', () => {
  it('jumps to the end frame in still mode and leaves a loop at rest', async () => {
    document.documentElement.classList.add('still');
    render(<WatchSampleForTest clip={gameClips.watchIn} />);
    await settle();
    expect(live.size).toBeGreaterThan(0);
    expect([...live].every((a) => a.playState === 'finished')).toBe(true);
    cleanup();
    live.clear();
    render(<WatchSampleForTest clip={gameClips.watchLoop} />);
    await settle();
    expect(live.size).toBe(0);
  });

  it('holds an entry clip that starts in a hidden document until the document shows', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    render(<WatchSampleForTest clip={gameClips.watchIn} />);
    await settle();
    const entry = [...live];
    expect(entry.length).toBeGreaterThan(0);
    expect(entry.every((a) => a.playState === 'paused' && a.currentTime === 0)).toBe(true);
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(entry.every((a) => a.playState === 'running')).toBe(true);
    // Hiding it again leaves a clip that has started alone.
    hidden.mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(entry.every((a) => a.playState === 'running')).toBe(true);
    hidden.mockRestore();
  });

  it('ends a held entry clip when the document shows after the in-app reduce motion turned on', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      render(<WatchSampleForTest clip={gameClips.watchIn} />);
      await settle();
      const entry = [...live];
      expect(entry.length).toBeGreaterThan(0);
      document.documentElement.setAttribute('data-reduce-motion', '');
      hidden.mockReturnValue(false);
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      expect(entry.map((a) => a.playState).filter((s) => s !== 'finished')).toEqual([]);
    } finally {
      document.documentElement.removeAttribute('data-reduce-motion');
      hidden.mockRestore();
    }
  });

  it('ends an entry clip at once in still mode even in a hidden document', async () => {
    document.documentElement.classList.add('still');
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    render(<WatchSampleForTest clip={gameClips.watchIn} />);
    await settle();
    expect([...live].every((a) => a.playState === 'finished')).toBe(true);
    hidden.mockRestore();
  });

  it('pauses a loop while the document is hidden', async () => {
    render(<WatchSampleForTest clip={gameClips.watchLoop} />);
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

  it('holds the watch loop where it stands while the window is away and goes on from there', async () => {
    function Watch({ on }: { on: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref}>
          <ClipNodes clip={gameClips.watchLoop} />
          <Sway root={ref} on={on} />
        </div>
      );
    }
    const { rerender } = render(<Watch on />);
    await settle();
    const loops = [...live];
    expect(loops.length).toBeGreaterThan(0);
    rerender(<Watch on={false} />);
    expect(loops.every((a) => a.playState === 'paused' && live.has(a))).toBe(true);
    rerender(<Watch on />);
    expect([...live]).toEqual(loops);
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
  });

  it('keeps a loop its caller paused when the document is hidden and shown again', async () => {
    function Watch({ on }: { on: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref}>
          <ClipNodes clip={gameClips.watchLoop} />
          <Sway root={ref} on={on} />
        </div>
      );
    }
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

  it('drives every data-g node a track names and plays hover backwards on reverse', async () => {
    let controls: ReturnType<typeof useGameClip> | undefined;
    function Hover() {
      const ref = useRef<HTMLDivElement>(null);
      controls = useGameClip(gameClips.keyboardBtnHover, ref);
      return (
        <div ref={ref}>
          {['btn', 'face', 'icon', 'label'].map((k) => (
            <span key={k} data-g={k} />
          ))}
        </div>
      );
    }
    render(<Hover />);
    expect(live.size).toBe(0);
    act(() => void controls!.play());
    expect(live.size).toBe(gameClips.keyboardBtnHover.tracks.length);
    act(() => void controls!.reverse());
    expect([...live].every((a) => a.playbackRate === -1)).toBe(true);
  });
});
