import type { AgenticComplexBridge, RuntimeSnapshot, StreamEvent, Unsubscribe } from './protocol';

export type * from './protocol';

declare global {
  interface Window {
    /** Injected by the shell; absent in a plain browser. */
    agenticComplex?: AgenticComplexBridge;
  }
}

type FakeModule = typeof import('./fake');

let fake: FakeModule | undefined;
// Unit tests get the fake bridge with this module; the pages load it through `loadFakeBridge`, so the app never fetches it.
if (import.meta.env.MODE === 'test') fake = await import('./fake');

/** A plain browser (dev, e2e) has no `window.agenticComplex`: each entry awaits this before its first render. */
export async function loadFakeBridge(): Promise<void> {
  if (import.meta.env.MODE === 'app' || window.agenticComplex) return;
  fake ??= await import('./fake');
}

let fallback: AgenticComplexBridge | undefined;

/** Calls each listener still listening; one that throws is logged, so the others still get the event. */
function each<L>(listeners: Set<L>, call: (l: L) => void) {
  for (const l of [...listeners]) {
    if (!listeners.has(l)) continue;
    try {
      call(l);
    } catch (e) {
      console.error('stream listener failed', e);
    }
  }
}

/** `feed.subscribe` for all of a page's listeners through one subscription: opened by the first, closed when the last leaves. */
function sharedFeed(native: AgenticComplexBridge): AgenticComplexBridge['feed']['subscribe'] {
  const listeners = new Set<{ onEvent: (e: StreamEvent) => void; onReload: () => void }>();
  let close: Unsubscribe | null = null;
  return (onEvent, onReload) => {
    const l = { onEvent, onReload };
    listeners.add(l);
    close ??= native.feed.subscribe(
      (e) => each(listeners, (x) => x.onEvent(e)),
      () => each(listeners, (x) => x.onReload()),
    );
    return () => {
      if (!listeners.delete(l) || listeners.size > 0) return;
      close?.();
      close = null;
    };
  };
}

/** `app.onRuntime` shared as `sharedFeed`; a listener that joins late gets the last snapshot, as a subscription of its own would. */
function sharedRuntime(native: AgenticComplexBridge): AgenticComplexBridge['app']['onRuntime'] {
  const listeners = new Set<{ cb: (s: RuntimeSnapshot) => void }>();
  let close: Unsubscribe | null = null;
  let last: RuntimeSnapshot | null = null;
  return (cb) => {
    const l = { cb };
    listeners.add(l);
    if (close) {
      queueMicrotask(() => last && listeners.has(l) && cb(last));
    } else {
      close = native.app.onRuntime((s) => {
        last = s;
        each(listeners, (x) => x.cb(s));
      });
    }
    return () => {
      if (!listeners.delete(l) || listeners.size > 0) return;
      close?.();
      close = null;
      last = null;
    };
  };
}

const shared = new WeakMap<AgenticComplexBridge, AgenticComplexBridge>();

/** The shell's bridge with `feed.subscribe` and `app.onRuntime` shared, since each native subscription costs an IPC message and a
 *  parse per event; every other member is read through to the shell's own. */
function sharing(native: AgenticComplexBridge): AgenticComplexBridge {
  let b = shared.get(native);
  if (!b) {
    b = Object.create(native, {
      app: { value: Object.create(native.app, { onRuntime: { value: sharedRuntime(native), writable: true, configurable: true } }) },
      feed: { value: Object.create(native.feed, { subscribe: { value: sharedFeed(native), writable: true, configurable: true } }) },
    }) as AgenticComplexBridge;
    shared.set(native, b);
  }
  return b;
}

/** Native bridge when the shell injected one, otherwise a shared fake bridge. */
export function getBridge(): AgenticComplexBridge {
  if (window.agenticComplex) return sharing(window.agenticComplex);
  // The shell opens the first-run guide as main.html#/onboarding on its own `onboarding` surface.
  const surface = document.documentElement.dataset.surface === 'stack' ? 'stack' : window.location.hash.startsWith('#/onboarding') ? 'onboarding' : 'main';
  if (!fake) throw new Error('no window.agenticComplex and the fake bridge is not loaded (loadFakeBridge)');
  fallback ??= fake.createFakeBridge({ surface });
  return fallback;
}
