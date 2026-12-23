import { type AttentionSample, decodeRect, type HelperY, type Rect as HelperRect, type ReflexState } from './attention.ts';
import { asObject, finiteNumber } from '../../../../protocol/ui-bridge/values.mts';
import type { KeepClearRect } from './keepclear.ts';
import type { Rect } from './placement.ts';

/** Points. A field over `fieldMax` is a document view, of which only the caret counts. */
const FEED = { fieldMax: { w: 800, h: 160 }, caretGrow: { w: 60, h: 8 } } as const;

export function fromHelper(r: HelperRect, mainHeight: number, y: HelperY): Rect {
  return { x: r.x, y: y(r.y, r.height, mainHeight), w: r.width, h: r.height };
}

export interface Focus { pid: number; frame: HelperRect; caret: HelperRect | null; editable: boolean }

export function decodeFocus(v: unknown): Focus | null {
  const o = asObject(v);
  const frame = o && decodeRect(o.frame);
  if (!o || !frame || finiteNumber(o.pid) === null) return null;
  return { pid: o.pid as number, frame, caret: decodeRect(o.caret), editable: o.editable === true };
}

export function decodeRects(v: unknown): HelperRect[] {
  return Array.isArray(v) ? v.map(decodeRect).filter((x): x is HelperRect => x !== null) : [];
}

interface FeedReading { focus: Focus | null; buttons: HelperRect[]; banners: HelperRect[]; ime: HelperRect[]; reflex: ReflexState | null }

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

export class FullscreenHider {
  hidden = false;
  private wasCaptured = false;
  /** An unread `screenCaptured` (the mic or camera in use) does not end a capture. */
  private capturing = false;
  /** A capture began while she was hidden for another reason: hide her when that reason shows her. */
  private captureOwed = false;

  sampled(s: AttentionSample, avatarHidden: boolean, hideOnScreenCapture: () => boolean): { hide: boolean } | null {
    if (s.screenCaptured !== null) this.capturing = s.screenCaptured;
    const captured = this.capturing && hideOnScreenCapture();
    const wasCaptured = this.wasCaptured;
    this.wasCaptured = captured;
    if (this.hidden) {
      if (captured) return null;
      this.hidden = false;
      return { hide: false };
    }
    // Owed only from its start, so a user who shows her again during a capture keeps it.
    this.captureOwed = captured && (this.captureOwed || !wasCaptured);
    if (!this.captureOwed || avatarHidden) return null;
    this.captureOwed = false;
    this.hidden = true;
    return { hide: true };
  }

  userSet(): void {
    this.hidden = false;
  }
}
