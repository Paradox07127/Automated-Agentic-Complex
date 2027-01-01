import { type AttentionWindow, mayBePrivate } from './attention.ts';
import type { CaptureWindow } from './capture-rules.ts';
import { int, str } from './json.ts';
import { timelineRecord, type TimelineRecord } from './timeline.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

/** The focused element. `key` is the helper's `element_key`, or, where it gives none (Windows), one made from what the element reads. */
export interface FocusedField {
  key: string;
  pid: number;
  app: string | null;
  bundleId: string | null;
  role: string | null;
  subrole: string | null;
  /** AXTitle, else AXDescription, else AXPlaceholderValue (the helper's `label`). */
  label: string | null;
  valueLength: number | null;
  windowTitle: string | null;
  doc: string | null;
  selectedText: string | null;
  /** The field's text, only from a watch with `read_value`. */
  value: string | null;
}

type Place = Pick<FocusedField, 'pid' | 'app' | 'bundleId' | 'windowTitle' | 'doc'>;

function placed(kind: TimelineRecord['kind'], e: Place, ts: number): TimelineRecord {
  return { ...timelineRecord(kind, ts, { app: e.app, bundleId: e.bundleId, pid: e.pid, windowId: null, title: e.windowTitle, urlHost: null }),
    doc: e.doc };
}

const inField = (kind: TimelineRecord['kind'], e: FocusedField, ts: number): TimelineRecord => ({ ...placed(kind, e, ts),
  target: { role: e.role, subrole: e.subrole, title: e.label, description: null, identifier: null, value: null } });

/** An `ax.notification`'s `element` as the focused element of the watched app; null when the
 *  helper could not read one. The key is `element_key`, else the element's pid, roles and label. */
export function decodeElement(raw: unknown, pid: number, app: string | null, bundleId: string | null): FocusedField | null {
  const o = asObject(raw);
  if (!o) return null;
  const role = str(o.role), subrole = str(o.subrole), label = str(o.label);
  return {
    key: str(o.element_key) ?? JSON.stringify([pid, role, subrole, label]), pid, app, bundleId, role, subrole, label,
    valueLength: int(o.value_length), windowTitle: str(o.window_title), doc: str(o.doc), selectedText: str(o.selected_text),
    value: str(o.value),
  };
}

interface TypedRun { element: FocusedField; first: number; last: number; count: boolean }

/** Turns AX notifications into few records: where the input is, what was typed there and what was selected. Every record
 *  leaves through `tick`, stamped with the time it was closed, so a batch stays in time order. Times in Unix seconds. */
export class TypingCoalescer {
  static readonly VALUE_QUIET = 1.5;
  static readonly VALUE_MAX_SPAN = 10;
  static readonly SELECTION_QUIET = 0.8;

  private outbox: TimelineRecord[] = [];
  private run: TypedRun | null = null;
  private focusedKey: string | null = null;
  private knownLength: number | null = null;
  private selection: { element: FocusedField; at: number; count: boolean } | null = null;
  private lastSelection: { key: string; text: string } | null = null;
  private lastPlace: Place | null = null;

  /** The input is in this window and document. */
  place(e: Place, ts: number): void {
    const last = this.lastPlace;
    if (last && last.pid === e.pid && last.windowTitle === e.windowTitle && last.doc === e.doc) return;
    this.lastPlace = e;
    this.outbox.push(placed('focus', e, ts));
  }

  focus(e: FocusedField, ts: number): void {
    if (this.run && this.run.element.key !== e.key) this.close(ts);
    if (this.focusedKey !== e.key) this.knownLength = e.valueLength;
    this.focusedKey = e.key;
    this.place(e, ts);
  }

  /** `e.valueLength` is the length right after the change. */
  valueChanged(e: FocusedField, ts: number, count: boolean): void {
    const open = this.run;
    // A field emptied in one change (sent on Return, cleared) ends the run at its last edit, before the Return's submit,
    // else the run's text would be '' and the submit would come before the typing.
    const emptied = e.valueLength === 0 && this.focusedKey === e.key && (this.knownLength ?? 0) > 1;
    if (open && open.element.key === e.key && emptied) this.close(open.last);
    else if (open && (open.element.key !== e.key || ts - open.first >= TypingCoalescer.VALUE_MAX_SPAN)) this.close(ts);
    if (this.focusedKey !== e.key) this.knownLength = null;
    this.focusedKey = e.key;
    if (e.valueLength !== null) this.knownLength = e.valueLength;
    this.run = { element: e, first: this.run?.first ?? ts, last: ts, count };
  }

  selectionChanged(e: FocusedField, ts: number, count: boolean): void {
    this.selection = { element: e, at: ts, count };
  }

  forgetCounts(): void {
    for (const r of this.outbox) r.value_len = null;
    if (this.run) this.run.count = false;
    if (this.selection) this.selection.count = false;
  }

  /** A `text_input` carries the length and the text the last change reported. */
  tick(now: number): TimelineRecord[] {
    const open = this.run;
    if (open && (now - open.last >= TypingCoalescer.VALUE_QUIET || now - open.first >= TypingCoalescer.VALUE_MAX_SPAN)) this.close(now);
    const pending = this.selection;
    if (pending && now - pending.at >= TypingCoalescer.SELECTION_QUIET) {
      this.selection = null;
      const text = pending.element.selectedText ?? '';
      const last = this.lastSelection;
      if (text !== '' && (last === null || last.key !== pending.element.key || last.text !== text)) {
        this.lastSelection = { key: pending.element.key, text };
        this.outbox.push({ ...inField('selection', pending.element, now), text, value_len: pending.count ? [...text].length : null });
      }
    }
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  /** Into the outbox in time order: a run closed at its last edit can be older than records queued since. */
  private close(ts: number): void {
    if (!this.run) return;
    const { element, count } = this.run, after = this.outbox.findIndex((e) => e.ts > ts);
    this.outbox.splice(after === -1 ? this.outbox.length : after, 0,
      { ...inField('text_input', element, ts), text: element.value, value_len: count ? element.valueLength : null });
    this.run = null;
  }
}

/** The sampled front window's state with the record's own window title, which may be
 *  newer than the sample's. A browser shares one pid across windows, so the sample is trusted only when the titles agree. */
export function captureWindow(r: Pick<TimelineRecord, 'app' | 'bundle_id' | 'pid' | 'window_title'>, front: AttentionWindow | null,
  frontIncognito: boolean | null, secureInput: boolean): CaptureWindow {
  const samePid = front?.pid === r.pid && front.bundleId === r.bundle_id, same = samePid && (r.window_title === null || r.window_title === front.title);
  const window: AttentionWindow = { app: r.app, bundleId: r.bundle_id, exe: samePid ? front.exe : null, pid: r.pid,
    windowId: samePid ? front.windowId : null, title: r.window_title ?? (same ? front.title : null), urlHost: same ? front.urlHost : null };
  return { window, incognito: same ? frontIncognito : (mayBePrivate(window.bundleId, window.exe) ? null : false), secureInput };
}
