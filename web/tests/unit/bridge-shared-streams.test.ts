import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot, StreamEvent } from '../../src/bridge/protocol';

// Each native subscription is its own IPC message and parse per event: a page's listeners share one.

afterEach(() => {
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('the shell bridge opens one subscription per stream for the whole page', () => {
  it('feed: three listeners make one subscribe, each gets every event and reload, and the last to leave closes it', () => {
    const native = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = native;
    let push: (e: StreamEvent) => void = () => {};
    let reload: () => void = () => {};
    const close = vi.fn();
    const subscribe = vi.spyOn(native.feed, 'subscribe').mockImplementation((cb, onReload) => ((push = cb), (reload = onReload), close));
    const got: string[] = [];
    const listen = (n: string) => getBridge().feed.subscribe((e) => got.push(`${n}:${e.event}`), () => got.push(`${n}:reload`));
    const offA = listen('a');
    const offB = listen('b');
    const offC = listen('c');
    expect(subscribe).toHaveBeenCalledTimes(1);
    push({ event: 'line', id: '1', data: '{}' });
    reload();
    expect(got).toEqual(['a:line', 'b:line', 'c:line', 'a:reload', 'b:reload', 'c:reload']);
    offA();
    offB();
    push({ event: 'line', id: '2', data: '{}' });
    expect(got.slice(6)).toEqual(['c:line']);
    expect(close).not.toHaveBeenCalled();
    offC();
    expect(close).toHaveBeenCalledTimes(1);
    getBridge().feed.subscribe(() => {}, () => {});
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it('app.onRuntime: a listener that joins late gets the last snapshot at once, without a second subscribe', async () => {
    const native = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = native;
    let push: (s: RuntimeSnapshot) => void = () => {};
    const close = vi.fn();
    const onRuntime = vi.spyOn(native.app, 'onRuntime').mockImplementation((cb) => ((push = cb), close));
    const first: RuntimeSnapshot[] = [];
    const late: RuntimeSnapshot[] = [];
    const offFirst = getBridge().app.onRuntime((s) => first.push(s));
    const snap = { revision: 1 } as unknown as RuntimeSnapshot;
    push(snap);
    const offLate = getBridge().app.onRuntime((s) => late.push(s));
    await tick();
    expect(onRuntime).toHaveBeenCalledTimes(1);
    expect(first).toEqual([snap]);
    expect(late).toEqual([snap]);
    offFirst();
    offLate();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
