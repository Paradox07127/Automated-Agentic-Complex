import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot, StreamEvent } from '../../src/bridge/protocol';

afterEach(() => {
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('feed: a listener that throws or leaves takes no event from the others', () => {
  const native = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = native;
  let push: (e: StreamEvent) => void = () => {};
  vi.spyOn(native.feed, 'subscribe').mockImplementation((cb) => ((push = cb), () => {}));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const got: string[] = [];
  getBridge().feed.subscribe(() => { throw new Error('broken listener'); }, () => {});
  const leave = getBridge().feed.subscribe((e) => got.push(`a:${e.id}`), () => {});
  getBridge().feed.subscribe((e) => got.push(`b:${e.id}`), () => {});
  push({ event: 'line', id: '1', data: '{}' });
  leave();
  push({ event: 'line', id: '2', data: '{}' });
  expect(got).toEqual(['a:1', 'b:1', 'b:2']);
});

it('app.onRuntime: a listener that joins late gets the last snapshot', async () => {
  const native = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = native;
  let push: (s: RuntimeSnapshot) => void = () => {};
  vi.spyOn(native.app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  getBridge().app.onRuntime(() => {});
  const snap = { revision: 1 } as unknown as RuntimeSnapshot;
  push(snap);
  const late: RuntimeSnapshot[] = [];
  getBridge().app.onRuntime((s) => late.push(s));
  await Promise.resolve();
  expect(late).toEqual([snap]);
});
