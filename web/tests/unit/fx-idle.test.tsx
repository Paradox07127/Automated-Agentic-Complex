import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useMemo, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gameClips, type GameClip } from '../../src/design/gameClips.generated';
import { Sway } from '../../src/pages/home/watchMotion';
import { Group } from '../../src/pages/tasks/List';
import type { ListRow } from '../../src/pages/tasks/rows';
import { delayClip, useGameClip } from '../../src/ui/fx/useGameClip';
import { IndexCell, WatchKey } from '../../src/ui/game';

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

  it('stops a running loop when Reduce Motion is turned on', async () => {
    render(<Watch on />);
    await settle();
    const loops = [...live];
    expect(loops.length).toBeGreaterThan(0);
    document.documentElement.setAttribute('data-reduce-motion', '');
    await settle();
    expect(loops.every((a) => a.playState === 'idle')).toBe(true);
  });

  it('does not resume a loop under the system Reduce Motion when the window is shown again', async () => {
    let calm = false;
    Object.assign(window, { matchMedia: () => ({ matches: calm, addEventListener() {}, removeEventListener() {} }) });
    try {
      const { rerender } = render(<Watch on />);
      await settle();
      const loops = [...live];
      expect(loops.length).toBeGreaterThan(0);
      calm = true;
      rerender(<Watch on={false} />);
      rerender(<Watch on />);
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      hidden.mockReturnValue(false);
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      expect(loops.some((a) => a.playState === 'running')).toBe(false);
    } finally {
      delete (window as Partial<Window>).matchMedia;
    }
  });

  it('leaves a row that has come in where it stands when its stagger delay changes', async () => {
    function Row({ index }: { index: number }) {
      const ref = useRef<HTMLDivElement>(null);
      const clip = useMemo(() => delayClip(gameClips.missionCellIn, index * 35), [index]);
      useGameClip(clip, ref, { autoplay: true });
      return (
        <div ref={ref}>
          <ClipNodes clip={gameClips.missionCellIn} />
        </div>
      );
    }
    const { rerender } = render(<Row index={0} />);
    await settle();
    expect(live.size).toBeGreaterThan(0);
    for (const a of live) a.finish();
    rerender(<Row index={1} />);
    await settle();
    expect(live.size).toBeGreaterThan(0);
    expect([...live].every((a) => a.playState === 'finished')).toBe(true);
  });

  it('an IndexCell that moves up the column keeps its entry instead of playing it again', async () => {
    const { rerender } = render(<IndexCell label="偏好" i={1} />);
    await settle();
    const entry = [...live];
    expect(entry.length).toBeGreaterThan(0);
    rerender(<IndexCell label="偏好" i={0} />);
    await settle();
    expect([...live]).toEqual(entry);
  });
});

describe('task list rings', () => {
  it("a tracked row's rings stop while the window is not in front and turn again when it is", async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const row: ListRow = { id: 'a', title: '周报', state: '进行中', sub: [], shape: 'trk', category: 'doing', src: 'role' };
    render(<Group group={{ key: 'g', title: '进行中', rows: [row] }} start={0} selected={null} onSelect={() => {}} />);
    await settle();
    const loops = [...live].filter((a) => a.iterations === Infinity);
    expect(loops.length).toBeGreaterThan(0);
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
    focus.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('blur')));
    expect(loops.every((a) => a.playState === 'paused')).toBe(true);
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(loops.every((a) => a.playState === 'running')).toBe(true);
  });
});

describe('useClipHover', () => {
  it('keeps a key down while it is held, though the press focuses it, and lifts it on release', () => {
    render(<WatchKey box={{ width: 80, height: 80 }} shift={[4, 4]} icon="search" title="搜索" onClick={() => {}} />);
    const key = screen.getByRole('button', { name: '搜索' });
    fireEvent.pointerEnter(key);
    const rise = [...live];
    expect(rise.length).toBeGreaterThan(0);
    // Chromium's order for a press on a key without focus: pointerdown, then focus.
    fireEvent.pointerDown(key);
    fireEvent.focus(key);
    expect(rise.every((a) => a.playState === 'paused' && a.currentTime === 0)).toBe(true);
    fireEvent.pointerUp(key);
    expect(rise.every((a) => a.playState === 'running')).toBe(true);
  });

  it('starts no clip on a key this machine cannot use, though Chromium sends it pointer events', () => {
    render(<WatchKey box={{ width: 80, height: 80 }} shift={[4, 4]} icon="search" title="搜索" off="这台机器做不了" onClick={() => {}} />);
    const key = screen.getByRole<HTMLButtonElement>('button', { name: '搜索' });
    expect(key.disabled).toBe(true);
    fireEvent.pointerEnter(key);
    fireEvent.pointerDown(key);
    fireEvent.pointerUp(key);
    fireEvent.pointerLeave(key);
    expect(live.size).toBe(0);
  });

  it('lets a lifted key go back down when it turns off under the pointer, as after a failed desktop action', () => {
    const props = { box: { width: 80, height: 80 }, shift: [4, 4] as const, icon: 'search' as const, title: '搜索', onClick: () => {} };
    const { rerender } = render(<WatchKey {...props} />);
    const key = screen.getByRole<HTMLButtonElement>('button', { name: '搜索' });
    fireEvent.pointerEnter(key);
    fireEvent.pointerDown(key);
    fireEvent.pointerUp(key);
    const rise = [...live];
    expect(rise.length).toBeGreaterThan(0);
    rerender(<WatchKey {...props} off="这台机器做不了" />);
    expect(key.disabled).toBe(true);
    fireEvent.pointerLeave(key);
    fireEvent.blur(key);
    expect(rise.every((a) => a.playbackRate === -1 && a.playState === 'running')).toBe(true);
  });
});
