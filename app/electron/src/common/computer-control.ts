// Computer control's rules: the grants, their budget and lifetimes, the interruption tickets, the socket
// request and answer shapes, and what each request asks of the platform helper. Times are Unix seconds.
import { type BlacklistRules, hides, isBrowser, type Rect, redactText } from './attention.ts';
import { i18n, tKey } from './i18n.ts';
import { asObject } from './json.ts';
import type { Point, Rect as PlaceRect, ScreenInfo } from './placement.ts';

export type ControlPermission = 'observation' | 'text' | 'image' | 'control';
export const PERMISSIONS: readonly ControlPermission[] = ['observation', 'text', 'image', 'control'];
/** Each grant's title. */
export const PERMISSION_TITLES: Readonly<Record<ControlPermission, string>> = {
  get observation() { return i18n.t('appCommon:computerControl.permissions.observation'); },
  get text() { return i18n.t('appCommon:computerControl.permissions.text'); },
  get image() { return i18n.t('appCommon:computerControl.permissions.image'); },
  get control() { return i18n.t('appCommon:computerControl.permissions.control'); },
};

/** One exact window of one process generation, with its geometry. */
export interface ControlTarget { bundleId: string; pid: number; windowId: number; launchedAt: number; frame: Rect }

export function sameTarget(a: ControlTarget | null | undefined, b: ControlTarget | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.bundleId === b.bundleId && a.pid === b.pid && a.windowId === b.windowId && a.launchedAt === b.launchedAt;
}

export function sameFrame(a: ControlTarget | null | undefined, b: ControlTarget | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.frame.x === b.frame.x && a.frame.y === b.frame.y && a.frame.width === b.frame.width && a.frame.height === b.frame.height;
}

/** A desktop tool's refusal: `message` is the Chinese text the agent reads, `shown()` the same in the display language. */
export class ControlError extends Error {
  readonly code: string;
  private readonly key: string;
  private readonly params: Record<string, string>;
  constructor(code: string, key: string, params: Record<string, string> = {}) {
    super(tKey(`appMain:controlError.${key}`, { ...params, lng: 'zh-Hans' }));
    this.code = code;
    this.key = key;
    this.params = params;
  }

  shown(): string {
    return tKey(`appMain:controlError.${this.key}`, this.params);
  }
}

/** The grants' constants and its snapshot limits. */
export const CONSENT = { controlActions: 20, controlSeconds: 120, grantSeconds: 600, snapshotSeconds: 60, snapshotsKept: 16 } as const;

/** No model output can create a grant. `snapshot` takes the helper's snapshot id. */
export class ControlConsent {
  epoch = 0;
  sessionId: string | null = null;
  target: ControlTarget | null = null;
  permissions = new Set<ControlPermission>();
  expiresAt = 0;
  stopped = false;
  controlActionsLeft = 0;
  controlExpiresAt = 0;
  private snapshots = new Map<string, { epoch: number; target: ControlTarget; at: number }>();

  grant(sessionId: string, target: ControlTarget, permission: ControlPermission, now: number): void {
    if (this.sessionId !== sessionId || !sameTarget(this.target, target) || this.stopped || now >= this.expiresAt) {
      this.revoke();
      this.sessionId = sessionId;
      this.target = target;
      this.stopped = false;
      this.expiresAt = now + CONSENT.grantSeconds;
    }
    if (permission === 'control') {
      this.expiresAt = now + CONSENT.grantSeconds;
      this.controlActionsLeft = CONSENT.controlActions;
      this.controlExpiresAt = now + CONSENT.controlSeconds;
    }
    this.permissions.add(permission);
    this.epoch += 1;
    this.snapshots.clear();
  }

  revoke(): void {
    this.epoch += 1;
    this.permissions = new Set();
    this.snapshots.clear();
    this.sessionId = null;
    this.target = null;
    this.expiresAt = 0;
    this.stopped = true;
  }

  /** A finished task gives back its grant; nothing is left stopped. Returns whether the session held a live grant. */
  release(sessionId: string, now: number): boolean {
    if (this.sessionId !== sessionId) return false;
    const live = !this.stopped && now < this.expiresAt;
    this.revoke();
    this.stopped = false;
    return live;
  }

  /** When `granted` next shrinks by itself; null if nothing is live. */
  nextExpiry(now: number): number | null {
    if (this.sessionId === null || this.stopped || now >= this.expiresAt) return null;
    if (!this.permissions.has('control') || this.controlActionsLeft <= 0 || now >= this.controlExpiresAt) return this.expiresAt;
    return Math.min(this.controlExpiresAt, this.expiresAt);
  }

  /** One capability less, without extending the others. */
  revokeOne(permission: ControlPermission): void {
    if (!this.permissions.delete(permission)) return;
    this.invalidateSnapshots();
  }

  check(sessionId: string, target: ControlTarget, permission: ControlPermission, now: number): void {
    const control = permission === 'control';
    if (this.stopped) throw new ControlError('stopped', 'stoppedRegrant');
    if (now >= this.expiresAt) throw new ControlError(control ? 'approval_required' : 'grant_expired', 'grantExpired');
    if (this.sessionId !== sessionId) throw new ControlError('session_not_granted', 'sessionNotGranted');
    if (!sameTarget(this.target, target)) {
      throw new ControlError(control ? 'approval_required' : 'target_changed', 'targetChangedRegrant');
    }
    if (!this.permissions.has(permission)) {
      throw new ControlError(control ? 'approval_required' : 'permission_required', 'needsPermission', { permission });
    }
    if (!this.granted(now).has(permission)) throw new ControlError('approval_required', 'grantUsedUp');
  }

  /** What is usable at `now`: control drops out once its act budget or its window is spent. */
  granted(now: number): Set<ControlPermission> {
    if (this.controlActionsLeft > 0 && now < this.controlExpiresAt) return new Set(this.permissions);
    return new Set([...this.permissions].filter((p) => p !== 'control'));
  }

  snapshot(sessionId: string, target: ControlTarget, now: number, id: string): string {
    this.check(sessionId, target, 'observation', now);
    for (const [key, s] of this.snapshots) if (now - s.at >= CONSENT.snapshotSeconds) this.snapshots.delete(key);
    if (this.snapshots.size >= CONSENT.snapshotsKept) {
      const oldest = [...this.snapshots].reduce((a, b) => (b[1].at < a[1].at ? b : a))[0];
      this.snapshots.delete(oldest);
    }
    this.snapshots.set(id, { epoch: this.epoch, target, at: now });
    return id;
  }

  validate(snapshotId: string, sessionId: string, target: ControlTarget, permission: ControlPermission, now: number): void {
    this.check(sessionId, target, permission, now);
    const s = this.snapshots.get(snapshotId);
    if (!s || s.epoch !== this.epoch) throw new ControlError('stale_snapshot', 'observationInvalid');
    if (!(now - s.at < CONSENT.snapshotSeconds) || now < s.at || !sameTarget(s.target, target)) {
      throw new ControlError('stale_snapshot', 'observationStale');
    }
  }

  /** Spends one act of the control budget. */
  consumeControl(): void {
    this.controlActionsLeft = Math.max(0, this.controlActionsLeft - 1);
    if (this.controlActionsLeft === 0) this.permissions.delete('control');
  }

  /** The granted session asking for another window ends its control grant, even if the window comes back. */
  targetRequested(sessionId: string, target: ControlTarget): void {
    if (this.sessionId !== sessionId || this.target === null || sameTarget(this.target, target)) return;
    this.permissions.delete('control');
    this.controlActionsLeft = 0;
  }

  invalidateSnapshots(): void {
    this.epoch += 1;
    this.snapshots.clear();
  }
}

/** A queued grant cannot undo a later Stop or user takeover. */
export class ControlInterruption {
  private revision = 0;
  private stoppedNow = false;
  private owner: string | null = null;

  get isStopped(): boolean {
    return this.stoppedNow;
  }

  prepare(session: string): void {
    this.revision += 1;
    this.owner = session;
  }

  ticket(): number {
    return this.revision;
  }

  interrupt(): number {
    this.revision += 1;
    this.stoppedNow = true;
    return this.revision;
  }

  interruptSession(session: string): boolean {
    if (this.owner !== session) return false;
    this.revision += 1;
    this.stoppedNow = true;
    return true;
  }

  activate(ticket: number, session: string): boolean {
    if (this.revision !== ticket) return false;
    this.stoppedNow = false;
    this.owner = session;
    return true;
  }
}

// ---- The panel's state

export type ComputerUsePhase = 'disabled' | 'ready' | 'waitingPermission' | 'observing' | 'executing' | 'verifying' | 'paused'
  | 'completed' | 'failed';
export type GrantState = 'off' | 'allowed' | 'systemPermissionRequired' | 'unavailable';

export const defaultAction = () => i18n.t('appCommon:computerControl.defaultAction');

export interface ComputerUsePanelState {
  phase: ComputerUsePhase;
  targetApp: string | null;
  action: string;
  scopeChips: string[];
  permissions: Partial<Record<ControlPermission, GrantState>>;
  pendingGrants: ControlPermission[];
  showsPermissionChoices: boolean;
  canResume: boolean;
  /** The shown request's opaque id, which a grant click carries back; null when no request is shown. */
  challenge: string | null;
}

export function initialPanelState(): ComputerUsePanelState {
  return { phase: 'disabled', targetApp: null, action: defaultAction(), scopeChips: [], permissions: {}, pendingGrants: [],
    showsPermissionChoices: true, canResume: false, challenge: null };
}

export const grantState = (s: ComputerUsePanelState, p: ControlPermission): GrantState => s.permissions[p] ?? 'off';

/** A grant button can ask now: not already asked, and in a state a click acts on. */
export function canRequest(s: ComputerUsePanelState, p: ControlPermission): boolean {
  return !s.pendingGrants.includes(p) && ['off', 'allowed', 'systemPermissionRequired'].includes(grantState(s, p));
}

/** Protocol.ts `ComputerUseState` of `computerUse.state` and `computerUse.onState`. */
export function computerUseState(s: ComputerUsePanelState): { granted: ControlPermission[]; active: boolean } {
  return { granted: PERMISSIONS.filter((p) => grantState(s, p) === 'allowed'),
    active: s.phase === 'observing' || s.phase === 'executing' || s.phase === 'verifying' };
}

/** The panel's words. */
export const MESSAGES = {
  get stopped() { return i18n.t('appCommon:computerControl.messages.stopped'); },
  get dismissed() { return i18n.t('appCommon:computerControl.messages.dismissed'); },
  get closed() { return i18n.t('appCommon:computerControl.messages.closed'); },
  get intervened() { return i18n.t('appCommon:computerControl.messages.intervened'); },
  get systemPermission() { return i18n.t('appCommon:computerControl.messages.systemPermission'); },
  get noChallenge() { return i18n.t('appCommon:computerControl.messages.noChallenge'); },
  get waiting() {
    return i18n.t('appCommon:computerControl.messages.waiting', { count: CONSENT.controlActions, minutes: CONSENT.controlSeconds / 60 });
  },
  get disabled() { return i18n.t('appCommon:computerControl.messages.disabled'); },
};

/** Display redaction, not an assertion that every secret is recognized; whitespace runs become
 *  one space, and past `limit` code points the text is cut and ends in an ellipsis. */
export function displayText(raw: string, limit: number): string {
  const safe = redactText([...raw].slice(0, 2048).join('')).split(/\s+/u).filter((s) => s !== '').join(' ');
  const points = [...safe];
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : safe;
}

/** What the panel, the stack card and `computerUse.onState` are given. */
export function displayState(s: ComputerUsePanelState): ComputerUsePanelState {
  return { ...s, targetApp: s.targetApp === null ? null : displayText(s.targetApp, 48), action: displayText(s.action, 180),
    scopeChips: s.scopeChips.slice(0, 4).map((c) => displayText(c, 24)) };
}

// ---- The panel's window; rects in the placement space (y up, as AppKit's)

export const PANEL_WIDTH = 336;

const containsPoint = (r: PlaceRect, p: Point) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;

/** The top quarter of her body on the visible frame of the screen her head is on; without her
 *  body, a point 16 pt in from the main screen's visible top right. */
export function headAnchor(body: PlaceRect | null, screens: readonly ScreenInfo[]): { head: PlaceRect; visible: PlaceRect } {
  if (body) {
    const screen = screens.find((s) => containsPoint(s.frame, { x: body.x + body.w / 2, y: body.y + body.h })) ?? screens[0];
    return { head: { x: body.x, y: body.y + body.h - body.h / 4, w: body.w, h: body.h / 4 }, visible: screen?.visibleFrame ?? body };
  }
  const visible = screens[0]?.visibleFrame ?? { x: 0, y: 0, w: 0, h: 0 };
  return { head: { x: visible.x + visible.w - 16, y: visible.y + visible.h - 16, w: 0, h: 0 }, visible };
}

/** Above her head (below it when there is no room), inside the visible frame; an open panel
 *  keeps its place and its top edge, and its height while the pointer is on it. */
export function panelFrame(head: PlaceRect, visible: PlaceRect, fittingHeight: number, current: PlaceRect | null, pointer: Point): PlaceRect {
  const fit = Math.min(Math.max(220, fittingHeight), Math.max(220, visible.h - 24));
  if (current) {
    const h = containsPoint(current, pointer) ? current.h : fit;
    return { x: Math.max(visible.x + 12, Math.min(current.x, visible.x + visible.w - current.w - 12)),
      y: Math.max(visible.y + 12, Math.min(current.y + current.h - h, visible.y + visible.h - h - 12)), w: current.w, h };
  }
  const x = Math.min(Math.max(head.x + head.w / 2 - PANEL_WIDTH / 2, visible.x + 12), visible.x + visible.w - PANEL_WIDTH - 12);
  let y = head.y + head.h + 12;
  if (y + fit > visible.y + visible.h) y = Math.max(visible.y + 12, head.y - fit - 12);
  return { x, y, w: PANEL_WIDTH, h: fit };
}

/** The phases StackSource.setComputerUse makes a card of; the web desktop then hides the panel. */
export const CARD_PHASES: ReadonlySet<ComputerUsePhase> = new Set(['observing', 'executing', 'verifying', 'paused']);

// ---- The socket's requests and answers (docs/architecture/tool-gateway.md)

/** A `control.request` event's request (the helper took its token off): the fields the host reads. */
export interface ControlRequest {
  id: unknown;
  method: string | null;
  sessionId: string | null;
  params: Record<string, unknown>;
  waitForPermission: boolean;
  waitForResume: boolean;
}

/** A request object as the socket handler reads it; null when it is not an object (the socket closes without an answer). */
export function decodeRequest(raw: unknown): ControlRequest | null {
  const o = asObject(raw);
  if (!o) return null;
  return { id: o.id ?? null, method: typeof o.method === 'string' ? o.method : null,
    sessionId: typeof o.session_id === 'string' ? o.session_id : null, params: asObject(o.params) ?? {},
    waitForPermission: o.wait_for_permission === true, waitForResume: o.wait_for_resume === true };
}

/** A session id the host takes: non-empty, at most 128 UTF-8 bytes. */
export function validSession(s: string | null): s is string {
  return s !== null && s !== '' && new TextEncoder().encode(s).length <= 128;
}

export type ControlResponse = Record<string, unknown>;

export const okResponse = (id: unknown, result: Record<string, unknown>): ControlResponse => ({ id: id ?? null, result });

/** `retryable` is written only on the answers that set it. */
export function errorResponse(id: unknown, code: string, message: string, retryable?: boolean): ControlResponse {
  return { id: id ?? null, error: { code, message, ...(retryable !== undefined && { retryable }) } };
}

/** A JSON number that is not a boolean. */
const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);

/** Absent is null; anything but a whole number in 1…max is `invalid_target`. */
export function requestedInteger(raw: Record<string, unknown>, key: string, max: number): number | null {
  if (!(key in raw) || raw[key] === null) return null;
  const n = num(raw[key]);
  if (n === null || !Number.isFinite(n) || !Number.isInteger(n) || n <= 0 || n > max) {
    throw new ControlError('invalid_target', 'positiveInteger', { key });
  }
  return n;
}

export const PID_MAX = 2 ** 31 - 1;
export const WINDOW_ID_MAX = 2 ** 32 - 1;

export function coordinate(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isFinite(n) && Math.abs(n) <= 100000 ? n : null;
}

/** The scroll's delta_y clamped to ±600, or `invalid_scroll`. */
export function scrollDelta(v: unknown): number {
  const n = num(v);
  if (n === null || !Number.isFinite(n) || !Number.isInteger(n) || Math.abs(n) > 10000) {
    throw new ControlError('invalid_scroll', 'deltaInteger');
  }
  return Math.max(-600, Math.min(600, n));
}

/** `desktop_act`'s actions: both helpers click and scroll with input tagged so their input watch skips it. */
export const ACTIONS: readonly string[] = ['press', 'set_value', 'type', 'click', 'scroll'];
export const ACTION_GAP_SECONDS = 0.25;
export const WAIT_SECONDS = 180;
export const TEXT_BYTES = 4096;
export const DRIVER = 'endfield-native-ax-v1';

/** `control.act`'s params for a checked `desktop_act`; throws the code a refusal before acting gives. */
export function actParams(snapshotId: string, params: Record<string, unknown>, frame: Rect, elementKnown: boolean): Record<string, unknown> {
  const action = params.action;
  if (typeof action !== 'string') throw new ControlError('invalid_action', 'actionMissing');
  const element = typeof params.element_id === 'string' && elementKnown ? params.element_id : null;
  switch (action) {
    case 'press':
      if (element === null) throw new ControlError('element_required', 'clickNeedsElement');
      return { snapshot_id: snapshotId, action, element_id: element };
    case 'set_value': case 'type': {
      const text = params.text;
      if (element === null || typeof text !== 'string' || new TextEncoder().encode(text).length > TEXT_BYTES) {
        throw new ControlError('invalid_text', 'textNeedsElement');
      }
      return { snapshot_id: snapshotId, action, element_id: element, text };
    }
    case 'click': case 'scroll': {
      const x = coordinate(params.x), y = coordinate(params.y);
      if (x === null || y === null || x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
        throw new ControlError('invalid_point', 'pointOutside');
      }
      return action === 'click' ? { snapshot_id: snapshotId, action, x, y }
        : { snapshot_id: snapshotId, action, x, y, delta_y: scrollDelta(params.delta_y) };
    }
    default:
      throw new ControlError('unsupported', 'actionUnsupported');
  }
}

/** The helper's error codes as agentd's; anything else is its catch-all `native_error`. */
const HELPER_CODES: Record<string, [string, string]> = {
  permission_denied: ['ax_permission_required', 'axPermission'],
  window_gone: ['target_changed', 'targetMoved'],
  target_changed: ['target_changed', 'targetMoved'],
  element_gone: ['element_required', 'elementGone'],
  element_required: ['element_required', 'elementGone'],
  stale_snapshot: ['stale_snapshot', 'windowStale'],
  secure_element: ['secure_element', 'secureElement'],
  secure_input: ['secure_input', 'secureInput'],
  action_refused: ['action_refused', 'actionRefused'],
  unsupported_action: ['unsupported', 'platformUnsupported'],
  invalid_text: ['invalid_text', 'textNeedsElement'],
  invalid_point: ['invalid_point', 'pointOutside'],
  invalid_scroll: ['invalid_scroll', 'scrollInvalid'],
  foreground_required: ['foreground_required', 'foregroundRequired'],
  occluded_target: ['occluded_target', 'occluded'],
  too_large: ['image_too_large', 'imageTooLarge'],
};

export function helperFailure(code: string): ControlError {
  const known = HELPER_CODES[code];
  return known ? new ControlError(known[0], known[1]) : new ControlError('native_error', 'nativeFailed');
}

export function targetJSON(t: ControlTarget): Record<string, unknown> {
  return { bundle_id: t.bundleId, pid: t.pid, window_id: t.windowId, process_generation: t.launchedAt,
    bounds: { x: t.frame.x, y: t.frame.y, width: t.frame.width, height: t.frame.height } };
}

/** Redacted, at most 512 characters. */
export const safeText = (s: string): string => [...redactText(s)].slice(0, 512).join('');

/** `control.observe`'s elements as `desktop_observe` gives them: the line's id, role, state and place, no text. */
export function observedElements(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(asObject).filter((e): e is Record<string, unknown> => e !== null && typeof e.element_id === 'string').map((e) => ({
    element_id: e.element_id, role: e.role, enabled: e.enabled ?? true,
    ...(asObject(e.bounds) && { bounds: e.bounds }),
    actions: Array.isArray(e.actions) ? e.actions.filter((a) => a === 'AXPress') : [],
  }));
}

const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A tree line with its text redacted; its diff sign, indent and number stay as they are. */
function redactedLine(line: string): string {
  const head = /^[~+-]?\t*(?:\d+ )?/.exec(line)![0];
  return head + redactText(line.slice(head.length));
}

/** `control.observe`'s text tree and what the user points at, as `desktop_observe` gives them; text redacted and only when asked. */
export function observedTree(r: Record<string, unknown>, text: boolean): Record<string, unknown> {
  const selected = text ? nullableText(r.selected_text) : null;
  return {
    // Redacted line by line and not cut: safeText's 512 characters would drop most lines, and a redaction that ran across
    // a line's start would take its number, which control.act addresses it by.
    tree: typeof r.tree === 'string' ? r.tree.split('\n').map(redactedLine).join('\n') : '',
    mode: r.mode === 'diff' ? 'diff' : 'full',
    lines: Number.isInteger(r.lines) && (r.lines as number) >= 0 ? r.lines : 0,
    truncated: r.truncated === true,
    focused: nullableText(r.focused),
    selected_text: selected === null ? null : safeText(selected),
    pointer: nullableText(r.pointer),
  };
}

/** One running app as `apps.running` gives it. */
export interface RunningApp { pid: number; name: string | null; appId: string; launchedAt: number }

export function decodeApps(result: Record<string, unknown>): RunningApp[] {
  const apps = Array.isArray(result.apps) ? result.apps.map(asObject) : [];
  return apps.filter((a): a is Record<string, unknown> => a !== null && Number.isInteger(a.pid)).map((a) => ({
    pid: a.pid as number, name: typeof a.name === 'string' ? a.name : null, appId: typeof a.app_id === 'string' ? a.app_id : '',
    launchedAt: typeof a.launched_at === 'number' ? a.launched_at : 0,
  }));
}

/** The choice of app: by pid and bundle id, never this shell's own processes, exactly one. */
export function chooseApp(apps: readonly RunningApp[], pid: number | null, bundle: string | null, ownPids: readonly number[]): RunningApp {
  const found = apps.filter((a) => (pid === null || a.pid === pid) && (bundle === null || a.appId === bundle) && !ownPids.includes(a.pid));
  if ((pid === null && bundle === null) || found.length !== 1 || found[0].appId === '') {
    throw new ControlError('target_ambiguous', 'targetRunningApp');
  }
  return found[0];
}

/** The refusals of an app: browsers, then the blacklist by app. */
export function appRefusal(app: RunningApp, rules: BlacklistRules, ownPids: readonly number[]): ControlError | null {
  if (isBrowser(app.appId)) return new ControlError('browser_driver_required', 'browserUnsupported');
  if (hides(rules, { app: app.name, bundleId: app.appId, pid: app.pid, windowId: null, title: null, urlHost: null }, ownPids)) {
    return new ControlError('blacklisted', 'appExcluded');
  }
  return null;
}

/** The refusal by window title. `title` is the window's CG title, null when it cannot be read (no
 *  Screen Recording): while any title rule exists such a window is refused, since the AX observation would still read it. */
export function titleRefusal(app: RunningApp, title: string | null, rules: BlacklistRules, ownPids: readonly number[]): ControlError | null {
  if (title === null) {
    return rules.titles.length > 0 ? new ControlError('blacklisted', 'titleUnreadable') : null;
  }
  if (hides(rules, { app: app.name, bundleId: app.appId, pid: app.pid, windowId: null, title, urlHost: null }, ownPids)) {
    return new ControlError('blacklisted', 'titleExcluded');
  }
  return null;
}
