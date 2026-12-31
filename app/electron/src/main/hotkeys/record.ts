// 录热键 for the settings page: the next hot key pressed in the main window, read from its
// contents' `before-input-event`, one recording at a time. Right Option alone (and on Windows right Ctrl alone) counts once
// it is released with no modifier down, as the platform helper's `input.modifiers` reads them.
import type { Input, WebContents } from 'electron';
import type { HotkeyRule } from '../../common/settings.ts';
import { type KeyInput, pauseHotkeys, recordedHotkey } from '../../common/desktop-hotkey.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { traits } from '../platform/index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** Chromium's codes of the keys macOS reports as flagsChanged, which the recorder leaves to the page. */
const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'CapsLock']);
const TIMEOUT_MS = 15_000;

export interface HotkeyRecorderOptions {
  /** The C12 platform helper; null without one, which records no right Option. */
  helper: HelperPort | null;
  /** macOS's helper knows no right Ctrl alone. */
  platform: ShellPlatform;
  /** The keys the helper holds (PushToTalk.pause): `on` while a recording runs, `on` false once it ends. */
  pause(on: boolean): void;
}

export class HotkeyRecorder {
  private readonly o: HotkeyRecorderOptions;
  private finish: ((name: string | null) => void) | null = null;

  constructor(o: HotkeyRecorderOptions) {
    this.o = o;
  }

  /** The config.json name of the next hot key; null on Esc, after 15 s, when another recording starts, when the page goes
   *  (navigation, crash or close) and on `cancel`. A null `contents` records nothing. */
  record(rule: HotkeyRule, contents: Pick<WebContents, 'on' | 'off' | 'isDestroyed'> | null): Promise<string | null> {
    this.cancel();
    if (!contents || contents.isDestroyed()) return Promise.resolve(null);
    return new Promise((resolve) => {
      let pending: string | null = null;
      const finish = (name: string | null) => {
        if (this.finish !== finish) return;
        this.finish = null;
        pauseHotkeys(false);
        this.o.pause(false);
        clearTimeout(timer);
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
        : code === 'ControlRight' && traits(this.o.platform).loneRightControl ? 'right_control' : null);
      /** True keeps the event from the page. */
      const feed = (input: KeyInput): boolean => {
        const name = rule === 'hold' ? lone(input.code) : null;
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
        // macOS's helper takes the talk key's letter as a place on the ANSI keyboard.
        const recorded = recordedHotkey(rule === 'hold' && this.o.platform === 'mac' ? { ...input, key: '' } : input, rule);
        if (recorded !== null) finish(recorded);
        return true;
      };
      const onInput = (e: { preventDefault(): void }, input: Input) => {
        // A virtual keyboard can send a named key with no physical position. Only a physical key has a left or right side.
        const key = input.code ? input : { ...input, code: input.key === ' ' ? 'Space' : input.key };
        if (feed(key)) e.preventDefault();
      };
      const onNavigation = (d: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (d.isMainFrame && !d.isSameDocument) finish(null);
      };
      const gone = () => finish(null);
      this.finish = finish;
      pauseHotkeys(true);
      this.o.pause(true);
      contents.on('before-input-event', onInput);
      contents.on('did-start-navigation', onNavigation);
      contents.on('render-process-gone', gone);
      contents.on('destroyed', gone);
      const timer = setTimeout(gone, TIMEOUT_MS);
    });
  }

  /** Ends the recording in progress with null. */
  cancel(): void {
    this.finish?.(null);
  }
}
