// A BrowserWindow in miniature for the overlay tests: what the overlay calls, recorded; `contents` events fire through `emit`.
import type { BrowserWindow } from 'electron';

type Handler = (...args: never[]) => void;

/** `calls` and `handlers` may be shared by the windows one test makes. */
export function fakeWindow(id: number, calls: string[] = [], handlers = new Map<string, Handler>()) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const emit = (name: string, ...args: unknown[]) => (handlers.get(name) as ((...a: unknown[]) => void) | undefined)?.(...args);
  const win = {
    webContents: { id, isDestroyed: () => false, send: () => {}, on: (name: string, fn: Handler) => handlers.set(name, fn) },
    on: (name: string, fn: Handler) => handlers.set(`win:${name}`, fn),
    isDestroyed: () => false,
    getMediaSourceId: () => 'window:720:0',
    loadURL: async (url: string) => { calls.push(`load ${url}`); },
    showInactive: () => calls.push('showInactive'),
    hide: () => calls.push('hide'),
    focus: () => calls.push('focus'),
    setFocusable: (on: boolean) => calls.push(`focusable ${on}`),
    setIgnoreMouseEvents: (on: boolean, o?: { forward?: boolean }) => calls.push(`ignore ${on}${on && o?.forward ? ' forward' : ''}`),
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => {
      bounds = b;
      calls.push(`bounds ${b.x},${b.y} ${b.width}x${b.height}`);
    },
    destroy: () => {
      calls.push('destroy');
      emit('win:closed');
    },
  };
  return { win: win as unknown as BrowserWindow, calls, emit };
}
