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

/** One native subscription for all of a page's listeners, opened by the first and closed when the last leaves. `open` gets
 *  `each`, which calls every listener still listening; one that throws is logged, so the others still get the event. */
function share<L>(open: (each: (call: (l: L) => void) => void) => Unsubscribe): (l: L) => Unsubscribe {
  const listeners = new Set<{ l: L }>();
  let close: Unsubscribe | null = null;
  const each = (call: (l: L) => void) => {
    for (const x of [...listeners]) {
      if (!listeners.has(x)) continue;
      try {
        call(x.l);
      } catch (e) {
        console.error('stream listener failed', e);
      }
    }
  };
  return (l) => {
    const x = { l };
    listeners.add(x);
    close ??= open(each);
    return () => {
      if (!listeners.delete(x) || listeners.size > 0) return;
      close?.();
      close = null;
    };
  };
}

function sharedFeed(native: AgenticComplexBridge): AgenticComplexBridge['feed']['subscribe'] {
  const join = share<{ onEvent: (e: StreamEvent) => void; onReload: () => void }>((each) =>
    native.feed.subscribe((e) => each((l) => l.onEvent(e)), () => each((l) => l.onReload())));
  return (onEvent, onReload) => join({ onEvent, onReload });
}

/** A listener that joins late gets the last snapshot, as a subscription of its own would. */
function sharedRuntime(native: AgenticComplexBridge): AgenticComplexBridge['app']['onRuntime'] {
  let last: RuntimeSnapshot | null = null;
  const join = share<(s: RuntimeSnapshot) => void>((each) => {
    const close = native.app.onRuntime((s) => {
      last = s;
      each((l) => l(s));
    });
    return () => {
      close();
      last = null;
    };
  });
  return (cb) => {
    let live = true;
    const late = last !== null;
    const leave = join(cb);
    if (late) queueMicrotask(() => live && last && cb(last));
    return () => {
      live = false;
      leave();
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
  if (!fallback) {
    const made = fake.createFakeBridge({ surface });
    fallback = surface === 'onboarding' ? fake.guideDemo(made) : made;
  }
  return fallback;
}
