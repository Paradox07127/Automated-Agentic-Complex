// 录热键 for the settings page: the next hot key pressed in the main window, read from its
// contents' `before-input-event`, one recording at a time. Right Option alone (and on Windows right Ctrl alone) counts once
// it is released with no modifier down, as the platform helper's `input.modifiers` reads them.
import type { Input, WebContents } from 'electron';
import type { ShellPlatform } from '../../common/config.ts';
import { type KeyInput, recordedHotkey } from '../../common/desktop-hotkey.ts';
import type { HelperReply } from '../helper/client.ts';
import { loneRightControl } from '../platform/index.ts';

/** Chromium's codes of the keys macOS reports as flagsChanged, which the recorder leaves to the page. */
const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'CapsLock']);
const TIMEOUT_MS = 15_000;

export interface HotkeyRecorderOptions {
  /** Fallback contents when `record` receives none; null while it is closed, which records nothing. */
  contents?(): Pick<WebContents, 'on' | 'off' | 'isDestroyed'> | null;
  /** The C12 platform helper; null without one, which records no right Option. */
  helper: { request(op: string, params?: Record<string, unknown>): Promise<HelperReply> } | null;
  clock?: { after(ms: number, fn: () => void): () => void };
  /** Absent is macOS, whose helper knows no right Ctrl alone. */
  platform?: ShellPlatform;
}

export class HotkeyRecorder {
  private readonly o: HotkeyRecorderOptions;
  private readonly platform: ShellPlatform;
  private session: { id: number; finish(name: string | null): void } | null = null;
  private lastId = 0;

  constructor(o: HotkeyRecorderOptions) {
    this.o = o;
    this.platform = o.platform ?? 'mac';
  }

  /** The config.json name of the next hot key; null on Esc, after 15 s, when another recording starts, when the page goes
   *  (navigation, crash or close) and on `cancel`. */
  record(rightOption: boolean, target?: Pick<WebContents, 'on' | 'off' | 'isDestroyed'> | null): Promise<string | null> {
    this.cancel();
    const contents = target !== undefined ? target : (this.o.contents?.() ?? null);
    if (!contents || contents.isDestroyed()) return Promise.resolve(null);
    this.lastId += 1;
    const id = this.lastId;
    const after = this.o.clock?.after ?? ((ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
    return new Promise((resolve) => {
      let pending: string | null = null;
      let stopTimer = () => {};
      const finish = (name: string | null) => {
        if (this.session?.id !== id) return;
        this.session = null;
        stopTimer();
        if (!contents.isDestroyed()) {
          contents.off('before-input-event', onInput);
          contents.off('did-start-navigation', onNavigation);
          contents.off('render-process-gone', gone);
          contents.off('destroyed', gone);
        }
        resolve(name);
      };
      const released = async (name: string) => {
        const reply = await this.o.helper?.request('input.modifiers');
        if (!reply?.ok) return;
        const { alt, shift, control, meta } = reply.result;
        if (!alt && !shift && !control && !meta) finish(name);
      };
      const lone = (code: string) => (code === 'AltRight' ? 'right_option'
        : code === 'ControlRight' && loneRightControl(this.platform) ? 'right_control' : null);
      /** True keeps the event from the page. */
      const feed = (input: KeyInput): boolean => {
        const name = rightOption ? lone(input.code) : null;
        if (name !== null) {
          const down = name === 'right_option' ? input.alt && !input.control : input.control && !input.alt;
          if (input.type === 'keyDown' && down && !input.shift && !input.meta) {
            pending = name;
          } else {
            if (input.type === 'keyUp' && pending === name) void released(name);
            pending = null;
          }
          return false;
        }
        pending = null;
        if (input.type !== 'keyDown' || MODIFIER_CODES.has(input.code)) return false;
        if (input.code === 'Escape') {
          finish(null);
          return true;
        }
        const recorded = recordedHotkey(input);
        if (recorded !== null) finish(recorded);
        return true;
      };
      const onInput = (e: { preventDefault(): void }, input: Input) => {
        if (feed(input)) e.preventDefault();
      };
      const onNavigation = (d: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (d.isMainFrame && !d.isSameDocument) finish(null);
      };
      const gone = () => finish(null);
      this.session = { id, finish };
      contents.on('before-input-event', onInput);
      contents.on('did-start-navigation', onNavigation);
      contents.on('render-process-gone', gone);
      contents.on('destroyed', gone);
      stopTimer = after(TIMEOUT_MS, () => finish(null));
    });
  }

  /** Ends the recording in progress with null. */
  cancel(): void {
    this.session?.finish(null);
  }
}
