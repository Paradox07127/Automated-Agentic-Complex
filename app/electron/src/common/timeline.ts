import { type AttentionWindow, type BlacklistRules, observationAppId } from './attention.ts';
import { type CaptureWindow, captureBlockReason, isSecureNode } from './capture-rules.ts';
import { str } from './json.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

/** `focus`: the window and document the input went to. */
export type TimelineKind = 'focus' | 'window' | 'click' | 'context_menu' | 'shortcut' | 'submit' | 'text_input' | 'selection';

interface TimelineTarget {
  role: string | null;
  subrole: string | null;
  title: string | null;
  description: string | null;
  identifier: string | null;
  value: string | null;
}

export interface TimelineTree { mode: 'full' | 'diff'; text: string }

/** One item of `POST /context/timeline`, in its wire names; every key is sent, null as null. Times in Unix seconds. */
export interface TimelineRecord {
  ts: number;
  kind: TimelineKind;
  app: string | null;
  bundle_id: string | null;
  pid: number | null;
  window_id: number | null;
  window_title: string | null;
  url_host: string | null;
  doc: string | null;
  target: TimelineTarget | null;
  keys: string | null;
  text: string | null;
  tree: TimelineTree | null;
  value_len: number | null;
}

/** A record of `w` that says nothing more yet. */
export function timelineRecord(kind: TimelineKind, ts: number, w: AttentionWindow): TimelineRecord {
  return { ts, kind, app: w.app, bundle_id: w.bundleId, pid: w.pid, window_id: w.windowId, window_title: w.title, url_host: w.urlHost,
    doc: null, target: null, keys: null, text: null, tree: null, value_len: null };
}

/** The records that say what the user did, kept only with share_screen_text. The others only say where and what the input was. */
const isAction = (r: TimelineRecord): boolean => r.kind !== 'focus' && r.kind !== 'text_input' && r.kind !== 'selection';

/** An `input.action`'s `target`, whose `label` is AXTitle, else AXDescription, else the placeholder. */
export function toTarget(raw: unknown): TimelineTarget | null {
  const o = asObject(raw);
  if (!o) return null;
  return { role: str(o.role), subrole: str(o.subrole), title: str(o.title) ?? str(o.label), description: str(o.description),
    identifier: str(o.identifier), value: str(o.value) };
}

/** `allowText` is share_screen_text (the recorder runs only with plugins.screen_awareness on); `allowTypedText` share_typed_text;
 *  `senseCounts` sense_input_counts. */
export interface TimelinePolicy { allowText: boolean; allowTypedText: boolean; senseCounts: boolean }

export const DEFAULT_TIMELINE_POLICY: TimelinePolicy = { allowText: false, allowTypedText: false, senseCounts: true };

/** Strip withdrawn fields from a private copy before queuing it or trying again. */
export function keepRecord(record: TimelineRecord, policy: TimelinePolicy): boolean {
  if (!policy.allowText && isAction(record)) return false;
  if (!policy.allowTypedText) {
    record.text = null;
    if (record.target) record.target.value = null;
  }
  if (!policy.senseCounts) record.value_len = null;
  return true;
}

/** The record as it may be queued, or null when it is dropped. Secure input keeps the record without what was typed or shown. */
export function filterRecord(record: TimelineRecord, window: CaptureWindow, rules: BlacklistRules, ownPids: readonly number[],
  policy: TimelinePolicy): TimelineRecord | null {
  const reason = captureBlockReason(window, rules, ownPids);
  if (reason !== null && reason !== 'secure_input') return null;
  const target = record.target && { ...record.target };
  const out: TimelineRecord = { ...record, bundle_id: observationAppId(window.window), url_host: window.window.urlHost,
    target, tree: record.tree && { ...record.tree } };
  if (reason === 'secure_input' || (target !== null && isSecureNode(target.role ?? '', target.subrole, target.title, target.description))) {
    out.text = null;
    out.tree = null;
    out.value_len = null;
    if (out.kind === 'shortcut') out.keys = null;
    if (target) target.value = null;
    if (target?.role === 'AXStaticText') target.title = null;  // the helper names clicked text by the text itself
  }
  return keepRecord(out, policy) ? out : null;
}
