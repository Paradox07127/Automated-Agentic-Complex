// Giving way to the user over the platform helper's readings: the screen targets she walks clear of and
// hiding her during a screen capture. The front window covering her is src/common/surfaces.ts's. Helper rects come in its
// coordinates (the main display's top left, y down) and leave in C3 global points through a `HelperY`.
// The helper already applies ScreenTargets.isEditable, caretRect, dialogButtons, bannerRects and imeRects (AX.swift AXRules).
import { type AttentionSample, decodeRect, type HelperY, type Rect as HelperRect, type ReflexState } from './attention.ts';
import { asObject } from './json.ts';
import type { KeepClearRect } from './keepclear.ts';
import type { Rect } from './placement.ts';

/** A focused field larger than `fieldMax` is a document view, of which only the caret counts; the points the caret grows by
 *  on each side. */
export const FEED = { fieldMax: { w: 800, h: 160 }, caretGrow: { w: 60, h: 8 } } as const;

/** `mainHeight` is the main display's height. */
export function fromHelper(r: HelperRect, mainHeight: number, y: HelperY): Rect {
  return { x: r.x, y: y(r.y, r.height, mainHeight), w: r.width, h: r.height };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The helper's `focus`, as far as the feed reads it. */
export interface Focus { pid: number; frame: HelperRect; caret: HelperRect | null; editable: boolean }

/** `ax.focused`'s `focus`; null when it is null or malformed. */
export function decodeFocus(v: unknown): Focus | null {
  const o = asObject(v);
  const frame = o && decodeRect(o.frame);
  if (!o || !frame || num(o.pid) === null) return null;
  return { pid: o.pid as number, frame, caret: decodeRect(o.caret), editable: o.editable === true };
}

/** A `rect` array such as `ax.overlays`' `banners`; malformed items are left out. */
export function decodeRects(v: unknown): HelperRect[] {
  return Array.isArray(v) ? v.map(decodeRect).filter((x): x is HelperRect => x !== null) : [];
}

/** Her own windows never take the focus. */
export function othersFocus(focus: Focus | null, ownPids: readonly number[]): Focus | null {
  return focus && !ownPids.includes(focus.pid) ? focus : null;
}

/** One read: `buttons` is `ax.dialog_buttons` of the focus's app, `reflex` AttentionSampler.reflex (C3 global points). */
export interface FeedReading { focus: Focus | null; buttons: HelperRect[]; banners: HelperRect[]; ime: HelperRect[]; reflex: ReflexState | null }

/** In C3 global points; `unit` is the helper's units per point at the focus. */
export function feedRects(r: FeedReading, mainHeight: number, y: HelperY, unit: number): KeepClearRect[] {
  const out: KeepClearRect[] = [];
  const at = (b: HelperRect) => fromHelper(b, mainHeight, y);
  const f = r.focus;
  if (f?.editable) {
    if (f.frame.width <= FEED.fieldMax.w * unit && f.frame.height <= FEED.fieldMax.h * unit) out.push({ kind: 'text_input', frame: at(f.frame) });
    if (f.caret) {
      const c = at(f.caret), g = { w: FEED.caretGrow.w * unit, h: FEED.caretGrow.h * unit };
      out.push({ kind: 'caret', frame: { x: c.x - g.w, y: c.y - g.h, w: c.w + 2 * g.w, h: c.h + 2 * g.h } });
    }
  }
  out.push(...r.buttons.map((b): KeepClearRect => ({ kind: 'dialog', frame: at(b) })));
  out.push(...r.banners.map((b): KeepClearRect => ({ kind: 'banner', frame: at(b) })));
  out.push(...r.ime.map((b): KeepClearRect => ({ kind: 'ime', frame: at(b) })));
  const x = r.reflex;
  if (x) out.push({ kind: x.kind, frame: { x: x.rect.x, y: x.rect.y, w: x.rect.width, h: x.rect.height } });
  return out;
}

// ---- Screen capture (a fullscreen app is given way to, not hidden from)

export type FullscreenStep = 'hide' | 'show' | 'none';

/** `captureStarted`: a capture began, or began while she was hidden for another reason that has since shown her. */
export function fullscreenStep(o: { captured: boolean; captureStarted: boolean; hiddenByUser: boolean;
  hiddenByFullscreen: boolean }): FullscreenStep {
  if (o.hiddenByFullscreen && !o.captured) return 'show';
  // Only on starting, so a user who shows her again during a capture keeps it.
  if (o.captureStarted && !o.hiddenByUser && !o.hiddenByFullscreen) return 'hide';
  return 'none';
}

export function captureHides(screenCaptured: boolean | null, hideOnScreenCapture: () => boolean): boolean {
  return screenCaptured === true && hideOnScreenCapture();
}

/** Hides her during a screen capture, after each attention sample; the hidden reason stays 'fullscreen'. */
export class FullscreenHider {
  /** She is hidden by this rule. */
  hidden = false;
  private wasCaptured = false;
  /** The last read screenCaptured: an unread one (the mic or camera in use) does not end a capture. */
  private capturing = false;
  /** A capture began while she was hidden for another reason: hide her when that reason shows her. */
  private captureOwed = false;

  /** `avatarHidden`: she is hidden for any reason. The step to take, or null. */
  sampled(s: AttentionSample, avatarHidden: boolean, config: { hideOnScreenCapture(): boolean }): { hide: boolean } | null {
    if (s.screenCaptured !== null) this.capturing = s.screenCaptured;
    const captured = captureHides(this.capturing, config.hideOnScreenCapture);
    const wasCaptured = this.wasCaptured;
    this.wasCaptured = captured;
    const owed = captured && (this.captureOwed || !wasCaptured);
    this.captureOwed = owed;
    if (captured === wasCaptured && !this.hidden && !(owed && !avatarHidden)) return null;
    const step = fullscreenStep({ captured, captureStarted: owed, hiddenByUser: avatarHidden && !this.hidden,
      hiddenByFullscreen: this.hidden });
    this.captureOwed = step === 'none' && owed && !this.hidden;
    if (step === 'none') return null;
    this.hidden = step === 'hide';
    return { hide: this.hidden };
  }

  /** A hide or show for any other reason: the capture ending does not undo it. */
  userSet(): void {
    this.hidden = false;
  }
}
