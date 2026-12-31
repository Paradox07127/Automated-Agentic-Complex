// One named window: whether it may be read now, and its picture. Never the window that happens to be in front.
import {
  type AttentionSample, type BlacklistRules, browserAsks, browserOf, browserState, mayBePrivate, type RawWindow, sampleKnown,
} from '../../common/attention.ts';
import { captureBlockReason } from '../../common/capture-rules.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import { captureFailure, decodeWindows, OwnCapture, windowNow } from '../../common/screen-context.ts';

interface WindowReadPorts {
  helper: HelperPort;
  blacklist(): BlacklistRules;
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  /** The last attention beat. */
  sample(): AttentionSample | null;
  /** The screen is locked or asleep. */
  screenOff(): boolean;
}

/** The window the user picked, as it was then. */
interface PickedWindow { window_id: number; pid: number; bundle_id: string | null }

type Found = NonNullable<ReturnType<typeof windowNow>>;

/** `window_gone`: no longer on screen as the picked program's window: closed, minimized or on another Space, which the
 *  helper does not tell apart. `unidentified`: the window list or the window's program could not be read. `browser`: a
 *  browser, whose page can change unseen. `paused`: the caller stopped or the screen is off. */
type PictureRefusal = NonNullable<ReturnType<typeof captureBlockReason>> | ReturnType<typeof captureFailure>
  | 'blacklist_unreadable' | 'unidentified' | 'browser' | 'paused';

/** The long side, in pixels, of a picture at most: one for a model, and one whose small writing is read on this computer. */
export const MODEL_SIDE = 1280;
const WORDS_SIDE = 1920;

export class WindowReader {
  private readonly ports: WindowReadPorts;
  private readonly own = new OwnCapture();

  constructor(ports: WindowReadPorts) {
    this.ports = ports;
  }

  /** A screenshot or OCR of ours is running or just ended. */
  captureRecent(): boolean {
    return this.own.recent(this.ports.now());
  }

  /** A picture of `picked` to read words from, allowed both before and after its capture, or why there is none. `current`: the caller
   *  still wants it. Call `refusal` again right before the picture is sent. */
  async picture(picked: PickedWindow, current: () => boolean): Promise<{ image: string } | { why: PictureRefusal }> {
    const before = await this.refusal(picked, current);
    if (before !== null) return { why: before };
    const shot = await this.shoot(picked.window_id, WORDS_SIDE);
    if (!shot.ok) return { why: captureFailure(shot.error.code) };
    const after = await this.refusal(picked, current);
    return after === null ? { image: shot.result.image.data } : { why: after };
  }

  /** Why no picture of `picked` may be taken or sent now; null when it may. */
  async refusal(picked: PickedWindow, current: () => boolean): Promise<PictureRefusal | null> {
    const on = () => current() && !this.ports.screenOff();
    const w = await this.find(picked.window_id, on);
    if (typeof w === 'string') return w;
    if (w.pid !== picked.pid) return 'window_gone';
    if (w.appId === null || picked.bundle_id === null) return 'unidentified';
    if (w.appId !== picked.bundle_id) return 'window_gone';
    if (browserOf(w) !== undefined) return 'browser';
    const now = await this.judge(w, on);
    if (now === null || !on()) return 'paused';
    const rules = this.ports.blacklist();
    return rules.all ? 'blacklist_unreadable' : captureBlockReason(now.window, rules, this.ports.ownPids());
  }

  /** The window `windowId` as it is now; null when it is not on screen, the list could not be read or `current` ended. */
  async windowNow(windowId: number, current: () => boolean): Promise<Found | null> {
    const w = await this.find(windowId, current);
    return typeof w === 'string' ? null : this.judge(w, current);
  }

  private async find(windowId: number, current: () => boolean): Promise<RawWindow | 'paused' | 'unidentified' | 'window_gone'> {
    if (!current()) return 'paused';
    const list = await this.ports.helper.request('windows.list', { include_titles: true });
    if (!current()) return 'paused';
    if (!list.ok) return 'unidentified';
    return decodeWindows(list.result).find((x) => x.windowId === windowId) ?? 'window_gone';
  }

  /** screen-context's windowNow of `w`, judged now by one guarded `attention.sample`, or for a browser window by
   *  one before and one after its browser is asked for its front tab, as a tab switch keeps the window id. The tab's answer
   *  stands only when it names `w` (browserState) and the same app was in front at both. */
  private async judge(w: RawWindow, current: () => boolean): Promise<Found | null> {
    let r = await this.guardedSample(current), browser: ReturnType<typeof browserState> | null = null;
    if (!current()) return null;
    const app = r.ok && !r.result.locked && r.result.secure_input === false ? this.askable(r, w) : null;
    if (app !== null && mayBePrivate(app.id, app.exe)) {
      let tab: HelperAnswer<'browser.front_tab'> | null = null;
      if (browserAsks(app.id)) {
        tab = await this.ports.helper.request('browser.front_tab', { app_id: app.id });
        if (!current()) return null;
        r = await this.guardedSample(current);
        if (!current()) return null;
        const now = this.askable(r, w);
        if (now?.id !== app.id || now.frontPid !== app.frontPid) tab = null;
      }
      browser = browserState({ appId: app.id, exe: app.exe }, tab, w.windowId);
    }
    // A helper that does not answer, a locked screen, and a last beat locked, asleep or in secure input count as secure input.
    const secure = !r.ok || r.result.locked || this.ports.sample()?.secureInput === true || await this.focusSecure(r);
    return windowNow([w], w.windowId, browser, secure);
  }

  /** The app id of `w` and the front process, while `w` is the front app's focused window or a window of ours is in front;
   *  null otherwise. A window listed without its app id is judged by the app id of the front app that has it focused. */
  private askable(r: HelperAnswer<'attention.sample'>, w: RawWindow): { id: string; exe: string | null | undefined; frontPid: number } | null {
    const front = r.ok ? r.result.front : null;
    if (front === null) return null;
    const focused = front.pid === w.pid && (w.appId === null || front.app_id === w.appId) && front.window?.window_id === w.windowId;
    const id = focused ? front.app_id : this.ports.ownPids().includes(front.pid) ? w.appId : null;
    return id === null ? null : { id, exe: w.exe ?? (focused ? front.exe : null), frontPid: front.pid };
  }

  guardedSample(current: () => boolean, titles = false): Promise<HelperAnswer<'attention.sample'>> {
    return sampleKnown(() => this.ports.helper.request('attention.sample', { include_media: false, guard_focus: true, ...(titles && { include_titles: true }) }),
      first => !first.locked && current());
  }

  /** A guarded `attention.sample` answer in secure input: `secure_input` not known false, or, with Accessibility granted, a
   *  focus the helper does not vouch for as no password field (`focus_clear`). Without Accessibility the macOS helper vouches
   *  for none; a permission that could not be read counts as granted. */
  async focusSecure(r: HelperAnswer<'attention.sample'> & { ok: true }): Promise<boolean> {
    if (r.result.secure_input !== false) return true;
    if (r.result.focus_clear === true) return false;
    return await this.accessibility() !== false;
  }

  /** AXIsProcessTrusted: `permissions.status`'s accessibility (Windows has none to grant). */
  async axTrusted(): Promise<boolean> {
    return await this.accessibility() === true;
  }

  /** Null when it could not be read. */
  private async accessibility(): Promise<boolean | null> {
    const r = await this.ports.helper.request('permissions.status', { kinds: ['accessibility'] });
    return r.ok ? r.result.accessibility === 'granted' || r.result.accessibility === 'notApplicable' : null;
  }

  shoot(windowId: number, longSide: number): Promise<HelperAnswer<'capture.window'>> {
    return this.capture('capture.window', { window_id: windowId, format: 'jpeg', max_long_side: longSide });
  }

  /** A capture of ours (screenshot or OCR) lights the capture indicator, which the attention sampler must not count. */
  async capture<K extends 'capture.window' | 'ocr.recognize'>(op: K, params: Record<string, unknown>): Promise<HelperAnswer<K>> {
    this.own.note(1, this.ports.now());
    try {
      return await this.ports.helper.request(op, params);
    } finally {
      this.own.note(-1, this.ports.now());
    }
  }
}
