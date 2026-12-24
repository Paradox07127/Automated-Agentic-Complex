import { type AttentionSample, fromHelper, type HelperY, type Rect as HelperRect, type ReflexState } from './attention.ts';
import type { KeepClearRect } from './keepclear.ts';
import type { C12Focus } from './ops.generated.ts';

/** Points. A field over `fieldMax` is a document view, of which only the caret counts. */
const FEED = { fieldMax: { w: 800, h: 160 }, caretGrow: { w: 60, h: 8 } } as const;

interface FeedReading { focus: C12Focus | null; buttons: HelperRect[]; banners: HelperRect[]; ime: HelperRect[]; reflex: ReflexState | null }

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
  if (x) out.push({ kind: x.kind, frame: x.rect });
  return out;
}

export class CaptureHider {
  hidden = false;
  private wasCaptured = false;
  /** An unread `screenCaptured` (the mic or camera in use) does not end a capture. */
  private capturing = false;
  /** A call app has the microphone. The screen indicator says nothing of a share while it does, so the call counts as one. */
  private calling = false;
  /** A capture began while she could not be hidden: hide her when she can be. */
  private captureOwed = false;

  /** `blocked`: she is hidden for another reason, or must stay. */
  sampled(s: AttentionSample, blocked: boolean, hideOnScreenCapture: () => boolean): { hide: boolean } | null {
    if (s.screenCaptured !== null) this.capturing = s.screenCaptured;
    if (s.callApp !== null) this.calling = s.callApp;
    const captured = (this.capturing || this.calling) && hideOnScreenCapture();
    const wasCaptured = this.wasCaptured;
    this.wasCaptured = captured;
    if (this.hidden) {
      if (captured) return null;
      this.hidden = false;
      return { hide: false };
    }
    // Owed only from its start, so a user who shows her again during a capture keeps it.
    this.captureOwed = captured && (this.captureOwed || !wasCaptured);
    if (!this.captureOwed || blocked) return null;
    this.captureOwed = false;
    this.hidden = true;
    return { hide: true };
  }

  userSet(): void {
    this.hidden = this.captureOwed = false;
  }
}
