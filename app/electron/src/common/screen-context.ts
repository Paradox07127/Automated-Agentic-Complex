// The screen context capture's rules over the platform helper's answers, and the bodies of agentd's `/context/text`, `/context/image`, and 屏幕识读's own ask.
// The privacy rules are attention.ts's and capture-rules.ts's; this file only applies them.
import { MAX_SAY } from '../../../../protocol/ui-bridge/desktop.mts';
import { type AttentionSample, type BlacklistRules, decodeRect, hides, isBrowser, mayBePrivate, type RawWindow, type Rect, redactText } from './attention.ts';
import { type CaptureWindow, captureBlockReason, isSecureNode, readGate } from './capture-rules.ts';
import { i18n } from './i18n.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** Counted in Unicode scalars, as agentd counts. */
export const scalarCount = (s: string): number => [...s].length;
const prefix = (s: string, n: number) => [...s].slice(0, n).join('');
const blank = (s: string) => s.trim() === '';

// ---- Consent

type ScreenContextLevel = 'status' | 'focused' | 'window';

/** Separate consent for text and pixels, and for the pixels she was asked to look at (`allowImages`) and those taken in
 *  the background (`allowBackgroundImages`). A narrower AX policy never silently expands to OCR. Local OCR keeps only text and
 *  its image never leaves the machine, so it needs the text consent, not the image one. */
export interface ContextPolicy { allowText: boolean; allowImages: boolean; allowBackgroundImages: boolean; level: ScreenContextLevel; redact: boolean }

/** config.json's `share_window_text`, `share_screenshots`, `share_background_screenshots`, `screen_context_level` (unknown is `focused`), `redact_sensitive`. */
export function contextPolicy(s: Record<string, unknown>): ContextPolicy {
  const level = s.screen_context_level;
  return {
    allowText: s.share_window_text === true, allowImages: s.share_screenshots === true,
    allowBackgroundImages: s.share_background_screenshots === true,
    level: level === 'status' || level === 'window' ? level : 'focused',
    redact: typeof s.redact_sensitive === 'boolean' ? s.redact_sensitive : true,
  };
}

export function allowsOCR(p: ContextPolicy): p is ContextPolicy & { level: 'focused' | 'window' } {
  return p.allowText && p.level !== 'status';
}

/** A feed request's `mode`: `text`, `ocr` or `image`; anything else is refused. An image's `reason` says whether the user
 *  asked for it. */
export function allowsRequest(p: ContextPolicy, mode: string, reason = ''): boolean {
  switch (mode) {
    case 'text': case 'ocr': return allowsOCR(p);
    case 'image': return reason === 'look' || reason === 'look_window' ? p.allowImages : p.allowBackgroundImages;
    default: return false;
  }
}

/** A shared epoch: a read started under an older generation is dropped even if consent came back before it returned. */
export class ContextConsent {
  policy: ContextPolicy;
  generation = 0;

  constructor(policy: ContextPolicy) {
    this.policy = policy;
  }

  /** False when `next` is the policy already in force. */
  configure(next: ContextPolicy): boolean {
    const p = this.policy;
    if (p.allowText === next.allowText && p.allowImages === next.allowImages
      && p.allowBackgroundImages === next.allowBackgroundImages && p.level === next.level && p.redact === next.redact) return false;
    this.policy = next;
    this.generation += 1;
    return true;
  }

  invalidate(): void {
    this.generation += 1;
  }
}

/** planSave: what agentd's `POST /context/privacy/sync` discards when consent narrows; agentd's window_text is text at
 *  `focused` or `window`. */
export function revokedKinds(old: ContextPolicy, next: ContextPolicy): string[] {
  const out: string[] = [];
  if (allowsOCR(old) && (!allowsOCR(next) || (old.level === 'window' && next.level !== 'window'))) out.push('window_text');
  if (old.allowImages && !next.allowImages) out.push('screenshots');
  if (old.allowBackgroundImages && !next.allowBackgroundImages) out.push('background_screenshots');
  return out;
}

// ---- Automatic reads

/** agentd's presence values of an absence (observation/user_now.py ABSENT). */
const ABSENT = ['asleep', 'locked', 'away'];
/** The least time between two automatic reads of an unchanged window, in seconds, by the reads in a row that found its
 *  text unchanged (the last entry for more). */
const READ_GAPS = [5, 10, 20, 60];
const NOTIFICATION_DELAY = 2;

/** When to read the front window's AX text; times in seconds. An app, window or focus change reads at once; otherwise
 *  only AX notifications ask for a read, at least 2 s after the first unanswered one and 5 s after the last read, which
 *  grows to 10, 20 and 60 s with each read in a row that found the text unchanged until a key press or a change. `user`
 *  is agentd's last `/user/coarse` answer: no reads while it calls the user away, and one when its absence ends. */
export class CaptureTriggers {
  private started = false;
  private windowId: number | null = null;
  private app: string | null = null;
  private focus: string | null = null;
  private absent = false;
  private lastRead = -Infinity;
  private notifiedAt: number | null = null;
  private unchangedReads = 0;

  update(now: number, frontWindowId: number | null, frontApp: string | null, focusedElement: string | null,
    user: { presence: string; absence: unknown }): boolean {
    const nowAway = ABSENT.includes(user.presence);
    const returned = this.absent && user.absence === null;
    const changed = !this.started || frontApp !== this.app || frontWindowId !== this.windowId || focusedElement !== this.focus || returned;
    if (changed) this.unchangedReads = 0;
    this.started = true;
    this.windowId = frontWindowId;
    this.app = frontApp;
    this.focus = focusedElement;
    this.absent = user.absence !== null;
    if (nowAway) return false;
    if (changed || (this.notifiedAt !== null && now - this.notifiedAt >= NOTIFICATION_DELAY && now - this.lastRead >= this.gap)) {
      this.lastRead = now;
      this.notifiedAt = null;
      return true;
    }
    return false;
  }

  /** The deadline for a notification's debounced read. */
  notificationDue(): number | null {
    return this.notifiedAt === null ? null : Math.max(this.notifiedAt + NOTIFICATION_DELAY, this.lastRead + this.gap);
  }

  /** The read just made found the text as last sent (true) or not. */
  readResult(unchanged: boolean): void {
    this.unchangedReads = unchanged ? this.unchangedReads + 1 : 0;
  }

  keyPressed(): void {
    this.unchangedReads = 0;
  }

  private get gap(): number {
    return READ_GAPS[Math.min(this.unchangedReads, READ_GAPS.length - 1)]!;
  }

  /** The front app posted a value, title or focus change. */
  axNotified(now: number): void {
    if (this.notifiedAt === null) this.notifiedAt = now;
  }
}

// ---- The window a request names

/** `windows.list`'s windows, front to back; malformed entries are skipped. */
export function decodeWindows(result: Obj): RawWindow[] {
  const list = Array.isArray(result.windows) ? result.windows : [];
  const out: RawWindow[] = [];
  for (const v of list) {
    const o = asObject(v);
    const bounds = o && decodeRect(o.bounds);
    const windowId = o && int(o.window_id), pid = o && int(o.pid);
    if (!o || !bounds || windowId === null || pid === null) continue;
    out.push({ windowId, pid, bounds, title: str(o.title), appName: str(o.app_name), appId: str(o.app_id) });
  }
  return out;
}

/** The listed window `windowId` with `browser`, the state its browser gives of it (null when none does); null when it
 *  is not on screen. Without a state a window that may be private reads as unknown. `bounds` is CG global, as
 *  `ax.window_text`'s `window_bounds`. */
export function windowNow(windows: readonly RawWindow[], windowId: number, browser: { host: string | null; incognito: boolean | null } | null,
  secureInput: boolean): { window: CaptureWindow; bounds: Rect } | null {
  const w = windows.find((x) => x.windowId === windowId);
  if (!w) return null;
  return {
    window: {
      window: { app: w.appName, bundleId: w.appId, pid: w.pid, windowId, title: w.title, urlHost: browser?.host ?? null },
      incognito: browser ? browser.incognito : mayBePrivate(w.appId) ? null : false,
      secureInput,
    },
    bounds: w.bounds,
  };
}

/** A window known only by the id agentd named, for a failure report. */
export function namedWindow(windowId: number): CaptureWindow {
  return { window: { app: null, bundleId: null, pid: null, windowId, title: null, urlHost: null }, incognito: null, secureInput: false };
}

/** The sample's front window as a capture target; null without one. */
export function frontWindow(sample: AttentionSample): CaptureWindow | null {
  return sample.front ? { window: sample.front, incognito: sample.frontIncognito, secureInput: sample.secureInput } : null;
}

/** The `error` agentd's `/context/image` accepts in place of an image. */
export type CaptureFailure = 'capture_failed' | 'permission_denied' | 'window_gone' | 'ax_unavailable' | 'ax_empty';

/** Why content captured from `pinned` must not be sent now that the window reads as `now`; null when unchanged. */
export function captureTargetChange(pinned: CaptureWindow, now: CaptureWindow | null, rules: BlacklistRules,
  ownPids: readonly number[]): CaptureFailure | null {
  if (!now || now.window.windowId !== pinned.window.windowId || now.window.pid !== pinned.window.pid) return 'window_gone';
  if (captureBlockReason(now, rules, ownPids) !== null) return 'permission_denied';
  if (now.incognito !== pinned.incognito) return 'permission_denied';
  // Another page in the same window.
  if (now.window.urlHost !== pinned.window.urlHost) return 'capture_failed';
  return null;
}

/** A `capture.window` error code as agentd's failure. */
export function captureFailure(code: string): CaptureFailure {
  return code === 'permission_denied' || code === 'window_gone' ? code : 'capture_failed';
}

/** For a `look_window` text request: the AX level the policy allows for it, or the failure to report. The focused level
 *  reads only the front window. Never OCR: agentd asks for an image itself when AX can't read the window. `block` is
 *  captureBlockReason's result. */
export function windowReadPlan(windowFound: boolean, p: ContextPolicy, isFront: boolean, block: string | null,
  axTrusted: boolean): { level: 'focused' | 'window' } | CaptureFailure {
  if (!windowFound) return 'window_gone';
  if (!allowsOCR(p) || block !== null || (p.level === 'focused' && !isFront)) return 'permission_denied';
  if (!axTrusted) return 'ax_unavailable';
  return { level: p.level };
}

// ---- Feed requests

/** `event: request` on `GET /feed`: agentd asks for the text, OCR text or screenshot of a window. */
export interface FeedRequest { seq: number; requestId: string; windowId: number; mode: string; reason: string }

/** Null for another event or a body without every field. */
export function feedRequest(e: { event: string; data: string }): FeedRequest | null {
  if (e.event !== 'request') return null;
  let o: Obj | null;
  try {
    o = asObject(JSON.parse(e.data));
  } catch {
    return null;
  }
  if (!o) return null;
  const seq = int(o.seq), windowId = int(o.window_id), requestId = str(o.request_id), mode = str(o.mode), reason = str(o.reason);
  if (seq === null || windowId === null || requestId === null || mode === null || reason === null) return null;
  return { seq, requestId, windowId, mode, reason };
}

// ---- Observations

/** `bounds` is `[x, y, width, height]`. */
interface ObservationNode {
  id: number; parent: number; role: string; label: string | null; value: string | null; selection: string | null; bounds: number[] | null;
}

/** What was actually read, not what a transport page fits. */
interface ObservationCoverage {
  status: string; scope: string; reasons: string[]; capturedNodes: number; capturedChars: number;
}

export interface Observation { snapshotId: string; text: string; nodes: ObservationNode[]; coverage: ObservationCoverage }

const rectArray = (r: Rect | null) => (r === null ? null : [r.x, r.y, r.width, r.height]);

/** An `ax.window_text` answer: the text and the node texts redacted when `redact`, password-like
 *  nodes (and what hangs under them) left out, the counts taken after both. */
export function axObservation(result: Obj, redact: boolean): { matched: boolean; observation: Observation } {
  const safe = (v: string | null) => (v !== null && redact ? redactText(v) : v);
  const dropped = new Set<number>();
  const nodes: ObservationNode[] = [];
  for (const v of Array.isArray(result.nodes) ? result.nodes : []) {
    const o = asObject(v);
    const id = o && int(o.id), parent = o && int(o.parent), role = o && str(o.role);
    if (!o || id === null || parent === null || role === null) continue;
    const label = str(o.label);
    if (dropped.has(parent) || isSecureNode(role, null, label)) {
      dropped.add(id);
      continue;
    }
    nodes.push({ id, parent, role, label: safe(label), value: safe(str(o.value)), selection: safe(str(o.selection)),
      bounds: rectArray(decodeRect(o.bounds)) });
  }
  const text = safe(str(result.text) ?? '') ?? '';
  const c = asObject(result.coverage);
  return {
    matched: result.matched === true,
    observation: {
      snapshotId: str(result.snapshot_id) ?? '', text, nodes,
      coverage: {
        status: str(c?.status) ?? 'partial', scope: str(c?.scope) ?? '',
        reasons: Array.isArray(c?.reasons) ? c.reasons.filter((r): r is string => typeof r === 'string') : [],
        capturedNodes: nodes.length, capturedChars: scalarCount(text),
      },
    },
  };
}

/** An `ocr.recognize` answer: the text and each line redacted when `redact`, the counts taken after. The helper's line
 *  boxes are normalized with the origin at the top left; agentd reads them with the origin at the bottom left. */
export function ocrObservation(result: Obj, snapshotId: string, redact: boolean): Observation {
  const safe = (v: string) => (redact ? redactText(v) : v);
  const nodes: ObservationNode[] = [];
  for (const v of Array.isArray(result.lines) ? result.lines : []) {
    const o = asObject(v);
    const text = o && str(o.text), b = o && decodeRect(o.bounds);
    if (text === null) continue;
    nodes.push({ id: nodes.length, parent: -1, role: 'OCRText', label: null, value: safe(text), selection: null,
      bounds: b === null ? null : [b.x, 1 - b.y - b.height, b.width, b.height] });
  }
  const text = safe(str(result.text) ?? '');
  return {
    snapshotId, text, nodes,
    coverage: { status: 'partial', scope: 'window_image_ocr_normalized_bottom_left', reasons: ['ocr_can_miss_visual_content'],
      capturedNodes: nodes.length, capturedChars: scalarCount(text) },
  };
}

const PAGE_SCALARS = 64_000;

/** Transport pages keep every Unicode scalar; an empty text is one empty page. */
function textPages(text: string): string[] {
  const all = [...text];
  const pages: string[] = [];
  for (let i = 0; i < all.length; i += PAGE_SCALARS) pages.push(all.slice(i, i + PAGE_SCALARS).join(''));
  return pages.length === 0 ? [''] : pages;
}

// ---- Bodies

export const TITLE_MAX = 512;

/** A node's null fields are left out. */
function nodeJson(n: ObservationNode): Obj {
  const out: Obj = { id: n.id, parent: n.parent, role: n.role };
  if (n.label !== null) out.label = n.label;
  if (n.value !== null) out.value = n.value;
  if (n.selection !== null) out.selection = n.selection;
  if (n.bounds !== null) out.bounds = n.bounds;
  return out;
}

function coverageJson(c: ObservationCoverage): Obj {
  return { status: c.status, scope: c.scope, reasons: c.reasons, captured_nodes: c.capturedNodes, captured_chars: c.capturedChars };
}

/** The pages of `POST /context/text`, and the signature an automatic read is deduplicated by; null
 *  when the window has no id or is blocked. The text and title are redacted when `redact`, the title cut to 512 scalars. */
export function contextTextBodies(w: CaptureWindow, text: string, source: 'ax' | 'ocr', requestId: string | null,
  observation: Observation, redact: boolean, rules: BlacklistRules, ownPids: readonly number[]): { bodies: Obj[]; signature: string } | null {
  const windowId = w.window.windowId;
  if (windowId === null || captureBlockReason(w, rules, ownPids) !== null) return null;
  const safeText = redact ? redactText(text) : text;
  const title = w.window.title === null ? null : prefix(redact ? redactText(w.window.title) : w.window.title, TITLE_MAX);
  // The nodes' structure only: a frame whose bounds alone moved is not sent again.
  const signature = `${title ?? ''}\u0000${safeText}\u0000${observation.nodes.length}\u0000${observation.nodes.map((n) => n.role).join('\u0001')}`;
  const pages = textPages(safeText);
  const coverage = coverageJson(observation.coverage);
  const nodes = observation.nodes.map(nodeJson);
  const bodies = pages.map((page, index) => {
    const body: Obj = {
      window_id: windowId, app: w.window.app ?? '', bundle_id: w.window.bundleId, title, text: page, source,
      secure_input: w.secureInput, incognito: w.incognito ?? true, url_host: w.window.urlHost,
      request_id: index === 0 ? requestId : null,
      // agentd keeps the metadata of the page that completes its snapshot, the last one sent.
      coverage, nodes: index === pages.length - 1 ? nodes : [], snapshot_id: observation.snapshotId,
      snapshot_page: index, snapshot_pages: pages.length,
    };
    if (w.window.pid !== null) body.pid = w.window.pid;
    return body;
  });
  return { bodies, signature };
}

/** `POST /context/image` with the JPEG; null when the window has no id or is blocked. */
export function contextImageBody(w: CaptureWindow, requestId: string, jpegBase64: string, rules: BlacklistRules,
  ownPids: readonly number[]): Obj | null {
  if (w.window.windowId === null || captureBlockReason(w, rules, ownPids) !== null) return null;
  return { request_id: requestId, window_id: w.window.windowId, url_host: w.window.urlHost, jpeg_base64: jpegBase64 };
}

/** `POST /context/image` in place of an image. It carries no window content, so the blacklist doesn't hold it back;
 *  `url_host` is always null, as the report may be for a window held back for its domain. */
export function imageFailureBody(w: CaptureWindow, requestId: string, failure: CaptureFailure): Obj | null {
  if (w.window.windowId === null) return null;
  return { request_id: requestId, window_id: w.window.windowId, url_host: null, error: failure };
}

/** An agentd answer; `status` 0 when agentd could not be reached. */
export interface AgentdReply { status: number; body: Obj | null }

export type ContextResult =
  | { kind: 'accepted' } | { kind: 'blocked'; reason: string } | { kind: 'rejected'; status: number; error: string } | { kind: 'failed' };

/** Why 屏幕识读 asks nothing (appCommon `look.why`). `browser`: a browser window is read by its picture only, and screenshots
 *  are off; `ax_permission`: no Accessibility grant, and screenshots are off. */
export type LookWhy = 'secure_input' | 'no_focus' | 'blacklisted' | 'incognito' | 'browser_unknown' | 'browser' | 'ax_permission' | 'paused';

/** `asked`: she answers about the window named `title`; `rejected`: agentd's `/say` refusal. */
/** The window 屏幕识读 reads, as `/say`'s `look_window`, and its name for the user; or why it may not be read. */
export type LookTarget = { why: LookWhy }
  | { title: string; window: { window_id: number; pid: number; app: string | null; bundle_id: string | null; title: string | null } };

export type LookResult =
  | { kind: 'asked'; lineId: string; title: string } | { kind: 'refused'; why: LookWhy }
  | { kind: 'rejected'; status: number; error: string; runtime: string | null } | { kind: 'failed' };

const rejected = (r: AgentdReply) => ({ kind: 'rejected' as const, status: r.status, error: str(r.body?.error) ?? '' });

/** `/context/text`: 202 with `accepted`. */
export function textResult(r: AgentdReply): ContextResult {
  if (r.status === 0) return { kind: 'failed' };
  const accepted = r.body?.accepted;
  if (r.status === 202 && typeof accepted === 'boolean') return accepted ? { kind: 'accepted' } : { kind: 'blocked', reason: str(r.body?.reason) ?? '' };
  return rejected(r);
}

/** `/context/image`: an image is accepted with 202, a failure report with 200. */
export function imageResult(r: AgentdReply, okStatus: 200 | 202): ContextResult {
  if (r.status === 0) return { kind: 'failed' };
  if (r.status === okStatus) return { kind: 'accepted' };
  if (r.status === 409 && r.body?.error === 'blocked') return { kind: 'blocked', reason: str(r.body?.reason) ?? '' };
  return rejected(r);
}

/** The refusal of 屏幕识读 on `w`, or null when its controls, else its picture, may be read. Its controls need the plug-in
 *  (`readPlugin`) and the screen on, as the user's own ask does while observation is paused; its picture needs `allowImages`
 *  and no pause. The plug-in off or the screen off say `paused`. */
export function lookRefusal(w: CaptureWindow, s: { rules: BlacklistRules; ownPids: readonly number[]; axTrusted: boolean;
  allowImages: boolean; paused: boolean; readPlugin: boolean; screenOff: boolean }): LookWhy | null {
  if (w.secureInput) return 'secure_input';
  // Before readGate, which judges a browser by its driver before the screen.
  if (!s.readPlugin || s.screenOff) return 'paused';
  const controls = readGate({ ...w, incognito: false },
    { purpose: 'control', readPlugin: true, screenOff: false, redact: true, rules: s.rules, ownPids: s.ownPids }).refusal;
  const browser = controls === 'browser_driver_required';
  if (controls !== null && !browser) return 'blacklisted';
  if (!browser && s.axTrusted) return null;
  const picture = captureBlockReason(w, s.rules, s.ownPids);
  if (browser && picture !== null) return picture;
  if (!s.allowImages) return browser ? 'browser' : 'ax_permission';
  return picture ?? (s.paused ? 'paused' : null);
}

/** `/say`'s answer to 屏幕识读's ask about the window named `title`. */
export function lookResult(r: AgentdReply, title: string): LookResult {
  if (r.status === 0) return { kind: 'failed' };
  const lineId = str(r.body?.line_id);
  if (r.status === 202 && lineId !== null) return { kind: 'asked', lineId, title };
  return { ...rejected(r), runtime: str(r.body?.runtime) };
}

/** For the log: metadata only. */
export function resultText(r: ContextResult | LookResult | null): string {
  if (r === null) return 'skipped';
  switch (r.kind) {
    case 'blocked': return `blocked(${r.reason})`;
    case 'rejected': return `rejected(${r.status}, ${r.error})`;
    case 'asked': return `asked(${r.lineId})`;
    case 'refused': return `refused(${r.why})`;
    default: return r.kind;
  }
}

// ---- Selection

/** 100 scalars under `MAX_SAY` leave room for a quick input action's instruction or prefix. */
export const SELECTION_LIMIT = MAX_SAY - 100;
/** nspasteboard.org markers of a password or a one-off item. */
const SKIPPED_TYPES = ['org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType'];

interface SelectionRead { source: 'selection' | 'clipboard'; text: string; truncated: boolean }

/** `refused` says why nothing was read; `empty`: no selected text and no usable clipboard text. */
export type SelectionDecision = { kind: 'read'; read: SelectionRead } | { kind: 'refused'; message: string } | { kind: 'empty' };

/** The clipboard's first item. */
interface ClipItem { types: string[]; text: string | null }

/** `clipboard.read`'s first item; null when there is none (a concealed clipboard has none). */
export function firstClipItem(result: Obj): ClipItem | null {
  const o = asObject(Array.isArray(result.items) ? result.items[0] : null);
  if (!o) return null;
  return { types: Array.isArray(o.types) ? o.types.filter((t): t is string => typeof t === 'string') : [], text: str(o.text) };
}

/** captureBlockReason for the front window, except that an incognito window refuses whatever the blacklist says. The
 *  selection is read from the controls, as lookRefusal reads them: only a browser's window can be of unknown private state,
 *  and a packaged app's while its program file `exe` (`apps.running`'s) is unknown. An exclusion by that file name holds for
 *  any app, as controlRefusal holds it. */
export function selectionBlockReason(front: CaptureWindow | null, rules: BlacklistRules, ownPids: readonly number[], exe: string | null): string | null {
  if (!front) return 'no_window';
  const id = front.window.bundleId;
  const w = isBrowser(id) || (exe === null && mayBePrivate(id)) ? front : { ...front, incognito: front.incognito ?? false };
  const byExe = exe !== null && hides({ ...rules, mode: 'deny' }, { ...front.window, bundleId: exe.toLowerCase() }, ownPids);
  return captureBlockReason(w, rules, ownPids) ?? (byExe ? 'blacklisted' : null) ?? (w.incognito === true ? 'incognito' : null);
}

function selectionMessage(reason: string): string {
  switch (reason) {
    case 'secure_input': case 'blacklisted': case 'incognito': case 'browser_unknown': return i18n.t(`appCommon:selection.${reason}`);
    default: return i18n.t('appCommon:selection.noWindow');
  }
}

function clip(text: string, source: SelectionRead['source'], limit: number): SelectionRead {
  return scalarCount(text) > limit ? { source, text: prefix(text, limit), truncated: true } : { source, text, truncated: false };
}

/** `axText`, `recheck` and `clipboard` are called only once the checks before them pass, each at most once. `recheck`
 *  gives the block reason of the front window after the selection read, as selectionBlockReason or `secure_input`. */
export async function decideSelection(secureInput: boolean, blockReason: string | null, axText: () => Promise<string | null>,
  recheck: () => Promise<string | null>, clipboard: () => Promise<ClipItem | null>, limit: number): Promise<SelectionDecision> {
  if (secureInput) return { kind: 'refused', message: selectionMessage('secure_input') };
  if (blockReason !== null) return { kind: 'refused', message: selectionMessage(blockReason) };
  const text = await axText();
  const again = await recheck();
  if (again !== null) return { kind: 'refused', message: selectionMessage(again) };
  if (text !== null && !blank(text)) return { kind: 'read', read: clip(text, 'selection', limit) };
  const item = await clipboard();
  if (!item || item.types.some((t) => SKIPPED_TYPES.includes(t)) || item.text === null || blank(item.text)) return { kind: 'empty' };
  return { kind: 'read', read: clip(item.text, 'clipboard', limit) };
}

// ---- Our own capture

/** Our own capture lights the capture indicator from about 0.7 s after it starts to 1 s after it ends; the attention
 *  sampler keeps its `screen_captured` from before while this says recent. Times in Unix milliseconds. */
export class OwnCapture {
  static readonly LINGER_MS = 3000;
  private at = -Infinity;
  private running = 0;

  note(delta: number, now: number): void {
    this.at = now;
    this.running += delta;
  }

  recent(now: number): boolean {
    return this.running > 0 || now - this.at < OwnCapture.LINGER_MS;
  }
}
