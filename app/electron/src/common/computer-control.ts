// Computer control's rules: what the plug-ins allow, the snapshots an act may point at, the socket
// request and answer shapes, and what each request asks of the platform helper. Times are Unix seconds.
import spec from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { hideAlso, hides, isBrowser, PRIVATE_KEY, PUTTY_KEY, type RawWindow, type Rect, redactText } from './attention.ts';
import { readGate, type ReadState } from './capture-rules.ts';
import { i18n, tKey } from './i18n.ts';
import { utf8Bytes } from './json.ts';
import type { HelperAnswer } from './push-to-talk.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { UI_LANGUAGES } from '../../../../protocol/i18n/language.mts';

export type ControlPermission = 'observation' | 'text' | 'image' | 'control';
export const PERMISSIONS: readonly ControlPermission[] = ['observation', 'text', 'image', 'control'];

/** What config.json allows now: `read` (observe, read values) while screen_reading or computer_use is on, `act` while
 *  computer_use is on, `images` (a window's picture beside its controls) while share_screenshots is on. Turning a plug-in on is the user's consent; no window is asked for again. */
export interface ControlEnabled { read: boolean; act: boolean; images: boolean }

/** The scopes `computerUse.state` reports as given. */
const allowedScopes = (on: ControlEnabled): ControlPermission[] =>
  PERMISSIONS.filter((p) => (p === 'control' ? on.act : on.read && (p !== 'image' || on.images)));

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

/** A desktop tool's refusal: `message` is the Chinese text the agent reads, with the helper's own reason after it when it
 *  gave one; `shown()` the Chinese text alone in the display language. */
export class ControlError extends Error {
  readonly code: string;
  /** The helper's own code, when the helper refused (`helperFailure`). */
  readonly helperCode: string | null;
  /** The helper's own English reason, at most `HELPER_DETAIL` characters. */
  readonly detail: string | null;
  private readonly key: string;
  private readonly params: Record<string, string>;
  constructor(code: string, key: string, params: Record<string, string> = {}, helperCode: string | null = null, detail: string | null = null) {
    const text = tKey(`appMain:controlError.${key}`, { ...params, lng: 'zh-Hans' });
    super(detail === null ? text : `${text}（helper: ${detail}）`);
    this.code = code;
    this.helperCode = helperCode;
    this.detail = detail;
    this.key = key;
    this.params = params;
  }

  shown(): string {
    return tKey(`appMain:${SHOWN[this.key] ?? `controlError.${this.key}`}`, this.params);
  }
}

/** The card's words in place of the agent's for the refusals that name its arguments or tell it what to do next. */
const SHOWN: Record<string, string> = {
  windowLookalike: 'control.sameWindows', windowAmbiguous: 'control.failed', targetRunningApp: 'control.failed', targetRequired: 'control.failed',
  deltaInteger: 'control.failed', positiveInteger: 'control.failed', selectUnsupported: 'control.failed', userStopped: 'controlError.actionStopped',
};

/** How long a snapshot stays valid, and how many are kept. */
export const SNAPSHOT = { seconds: 60, kept: 16 } as const;

/** The observations an act or a verify may point at: each of one session and one exact window, valid for `SNAPSHOT.seconds`
 *  and until `invalidate` takes it (an act, the user's input, a Stop). Ids are the helper's snapshot ids. */
export class ControlSnapshots {
  private snapshots = new Map<string, { session: string; target: ControlTarget; at: number }>();

  add(session: string, target: ControlTarget, now: number, id: string): void {
    for (const [key, s] of this.snapshots) if (now - s.at >= SNAPSHOT.seconds) this.snapshots.delete(key);
    if (this.snapshots.size >= SNAPSHOT.kept) {
      const oldest = [...this.snapshots].reduce((a, b) => (b[1].at < a[1].at ? b : a))[0];
      this.snapshots.delete(oldest);
    }
    this.snapshots.set(id, { session, target, at: now });
  }

  validate(id: string, session: string, target: ControlTarget, now: number): void {
    const s = this.snapshots.get(id);
    if (!s || s.session !== session) throw new ControlError('stale_snapshot', 'observationInvalid');
    if (!(now - s.at < SNAPSHOT.seconds) || now < s.at || !sameTarget(s.target, target)) {
      throw new ControlError('stale_snapshot', 'observationStale');
    }
  }

  /** Ends the snapshots `which` picks, all of them by default. */
  invalidate(which: (s: { session: string; target: ControlTarget }) => boolean = () => true): void {
    for (const [id, s] of this.snapshots) if (which(s)) this.snapshots.delete(id);
  }
}

// ---- The stack card's state

export type ComputerUsePhase = 'disabled' | 'ready' | 'observing' | 'executing' | 'verifying' | 'paused' | 'completed' | 'failed';

export const defaultAction = () => i18n.t('appCommon:computerControl.defaultAction');

/** What the host is doing, for the stack card and `computerUse.onState`. */
export interface ComputerUseActivity {
  phase: ComputerUsePhase;
  /** There is something to stop: a request at hand, or a task that acted and is not over, between its acts too. */
  active: boolean;
  targetApp: string | null;
  action: string;
  /** The window and the session. */
  scopeChips: string[];
}

export function initialActivity(): ComputerUseActivity {
  return { phase: 'ready', active: false, targetApp: null, action: defaultAction(), scopeChips: [] };
}

/** Protocol.ts `ComputerUseState` of `computerUse.state` and `computerUse.onState`. */
export function computerUseState(s: ComputerUseActivity, on: ControlEnabled): { granted: ControlPermission[]; active: boolean } {
  return { granted: allowedScopes(on), active: s.active };
}

/** The card's words. */
export const MESSAGES = {
  get stopped() { return i18n.t('appCommon:computerControl.messages.stopped'); },
  get closed() { return i18n.t('appCommon:computerControl.messages.closed'); },
  get intervened() { return i18n.t('appCommon:computerControl.messages.intervened'); },
  get disabled() { return i18n.t('appCommon:computerControl.messages.disabled'); },
};

/** Display redaction, not an assertion that every secret is recognized; whitespace runs become
 *  one space, and past `limit` code points the text is cut and ends in an ellipsis. */
function displayText(raw: string, limit: number): string {
  const safe = redactText([...raw].slice(0, 2048).join('')).split(/\s+/u).filter((s) => s !== '').join(' ');
  const points = [...safe];
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : safe;
}

/** What the stack card and `computerUse.onState` are given. */
export function displayState(s: ComputerUseActivity): ComputerUseActivity {
  return { ...s, targetApp: s.targetApp === null ? null : displayText(s.targetApp, 48), action: displayText(s.action, 180),
    scopeChips: s.scopeChips.slice(0, 4).map((c) => displayText(c, 24)) };
}

// ---- The socket's requests and answers (docs/architecture/tool-gateway.md)

const PIPE_PREFIX = '\\\\.\\pipe\\';

/** Path of the 0600 per-launch auth token file for `endpoint`: beside a Unix socket (`<base>.token`),
 *  or under `<localAppData>\Agentic Complex\run\<pipeName>.token` for a Windows named pipe. */
export function controlTokenPath(endpoint: string, localAppData?: string): string {
  if (endpoint.slice(0, PIPE_PREFIX.length).toLowerCase() === PIPE_PREFIX) {
    const pipeName = endpoint.slice(PIPE_PREFIX.length);
    const base = (localAppData ?? '').replace(/[\\/]+$/, '');
    return `${base}\\Agentic Complex\\run\\${pipeName}.token`;
  }
  return endpoint.endsWith('.sock') ? `${endpoint.slice(0, -5)}.token` : `${endpoint}.token`;
}

/** A `control.request` event's request (the helper took its token off): the fields the host reads. */
export interface ControlRequest {
  id: unknown;
  method: string | null;
  sessionId: string | null;
  params: Record<string, unknown>;
}

/** A request object as the socket handler reads it; null when it is not an object (the socket closes without an answer). */
export function decodeRequest(raw: unknown): ControlRequest | null {
  const o = asObject(raw);
  if (!o) return null;
  return { id: o.id ?? null, method: typeof o.method === 'string' ? o.method : null,
    sessionId: typeof o.session_id === 'string' ? o.session_id : null, params: asObject(o.params) ?? {} };
}

/** A session id the host takes: non-empty, at most 128 UTF-8 bytes. */
export function validSession(s: string | null): s is string {
  return s !== null && s !== '' && utf8Bytes(s) <= 128;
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
function scrollDelta(v: unknown): number {
  const n = num(v);
  if (n === null || !Number.isFinite(n) || !Number.isInteger(n) || Math.abs(n) > 10000) {
    throw new ControlError('invalid_scroll', 'deltaInteger');
  }
  return Math.max(-600, Math.min(600, n));
}

const ACT = spec.ops['control.act'].params.properties;
/** `desktop_act`'s actions, control.act's: both helpers send their mouse and key input tagged so their input watch skips it. */
export const ACTIONS: readonly string[] = ACT.action.enum;
/** The actions at a point of the window, which need the window where it was observed. */
export const POINT_ACTIONS: readonly string[] = ['click', 'scroll', 'right_click', 'double_click', 'drag'];
/** `key`'s key names and modifiers. Which combinations the helpers refuse is ops.json's `refused_keys`. */
export const KEYS: readonly string[] = ACT.key.enum;
export const MODIFIERS: readonly string[] = ACT.modifiers.items.enum;
/** After an act the window is read at once and then every `SETTLE_STEP_MS` until two reads in a row match, for at most
 *  `SETTLE_MAX_MS`, or `SETTLE_BUSY_MAX_MS` while the last read shows a busy indicator (`showsBusy`). */
export const SETTLE_STEP_MS = 300;
export const SETTLE_MAX_MS = 1000;
export const SETTLE_BUSY_MAX_MS = 5000;
/** Before the second read of an app that did not answer AX in time: the Mac helper reads no AX of that app for 2 s after. */
export const AX_RETRY_MS = 2200;
/** Independent deadlines. A later move must never shorten the quiet time of a click. */
export const USER_QUIET_MS = { move: 180, key: 600, click: 800 } as const;
const TEXT_BYTES = 4096;
export const DRIVER = 'agentic-complex-native-ax-v1';

/** `control.act`'s params for a checked `desktop_act`; throws the code a refusal before acting gives. */
export function actParams(snapshotId: string, params: Record<string, unknown>, frame: Rect, elementKnown: boolean): Record<string, unknown> {
  const action = params.action;
  if (typeof action !== 'string') throw new ControlError('invalid_action', 'actionMissing');
  const element = typeof params.element_id === 'string' && elementKnown ? params.element_id : null;
  const point = (x: unknown, y: unknown): { x: number; y: number } => {
    const px = coordinate(x), py = coordinate(y);
    if (px === null || py === null || px < 0 || py < 0 || px >= frame.width || py >= frame.height) {
      throw new ControlError('invalid_point', 'pointOutside');
    }
    return { x: px, y: py };
  };
  /** An optional element_id: absent, or one of the snapshot. */
  const optionalElement = (): Record<string, unknown> => {
    if (params.element_id !== undefined && element === null) throw new ControlError('element_required', 'elementGone');
    return element === null ? {} : { element_id: element };
  };
  switch (action) {
    case 'press':
      if (element === null) throw new ControlError('element_required', 'clickNeedsElement');
      return { snapshot_id: snapshotId, action, element_id: element };
    case 'set_value': case 'type': {
      const text = params.text;
      if (element === null || typeof text !== 'string' || utf8Bytes(text) > TEXT_BYTES) {
        throw new ControlError('invalid_text', 'textNeedsElement');
      }
      return { snapshot_id: snapshotId, action, element_id: element, text };
    }
    case 'click': case 'right_click': case 'double_click':
      return { snapshot_id: snapshotId, action, ...point(params.x, params.y) };
    case 'scroll':
      return { snapshot_id: snapshotId, action, ...point(params.x, params.y), delta_y: scrollDelta(params.delta_y) };
    case 'drag': {
      const to = point(params.to_x, params.to_y);
      return { snapshot_id: snapshotId, action, ...point(params.x, params.y), to_x: to.x, to_y: to.y };
    }
    case 'key': {
      const { key } = params, modifiers = params.modifiers ?? [];
      if (typeof key !== 'string' || !KEYS.includes(key) || !Array.isArray(modifiers)
        || !modifiers.every((m) => typeof m === 'string' && MODIFIERS.includes(m)) || new Set(modifiers).size !== modifiers.length) {
        throw new ControlError('invalid_key', 'keyInvalid');
      }
      return { snapshot_id: snapshotId, action, key, modifiers, ...optionalElement() };
    }
    case 'insert_text': {
      const text = params.text;
      if (typeof text !== 'string' || text === '' || utf8Bytes(text) > TEXT_BYTES) {
        throw new ControlError('invalid_text', 'textInvalid');
      }
      return { snapshot_id: snapshotId, action, text, ...optionalElement() };
    }
    case 'select': {
      if (element === null) throw new ControlError('element_required', 'elementGone');
      const { text, start, length } = params;
      const count = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
      if (text !== undefined && start === undefined && length === undefined && typeof text === 'string' && text !== ''
        && utf8Bytes(text) <= TEXT_BYTES) {
        return { snapshot_id: snapshotId, action, element_id: element, text };
      }
      if (text === undefined && count(start) && count(length)) return { snapshot_id: snapshotId, action, element_id: element, start, length };
      throw new ControlError('invalid_range', 'rangeInvalid');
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
  composition_active: ['composition_active', 'compositionActive'],
  action_refused: ['action_refused', 'actionRefused'],
  unsupported_action: ['unsupported', 'platformUnsupported'],
  invalid_text: ['invalid_text', 'textNeedsElement'],
  invalid_point: ['invalid_point', 'pointOutside'],
  invalid_scroll: ['invalid_scroll', 'scrollInvalid'],
  foreground_required: ['foreground_required', 'foregroundRequired'],
  occluded_target: ['occluded_target', 'occluded'],
  too_large: ['image_too_large', 'imageTooLarge'],
  invalid_key: ['invalid_key', 'keyInvalid'],
  invalid_range: ['invalid_range', 'rangeInvalid'],
  elevated_window: ['action_refused', 'elevatedWindow'],
  own_shortcut: ['action_refused', 'actionRefused'],
  wheel_route: ['action_refused', 'actionRefused'],
  // The secure desktop (a UAC prompt) is up: macOS refuses the same case as secure input.
  desktop_unavailable: ['secure_input', 'secureInput'],
  // layout_changed stays `native_error`: part of the text may have gone out.
};

/** Characters of the helper's reason the agent is given. */
const HELPER_DETAIL = 200;

/** `message`: the helper's error message, its own fixed English words that never hold what it read. */
export function helperFailure(code: string, message?: unknown): ControlError {
  const known = HELPER_CODES[code];
  const detail = typeof message === 'string' && message.trim() !== '' ? [...message.trim()].slice(0, HELPER_DETAIL).join('') : null;
  if (!known) return new ControlError('native_error', 'nativeFailed', {}, code, detail);
  // A text not yet in every language reads as its code's own.
  const key = UI_LANGUAGES.every((lng) => i18n.exists(`appMain:controlError.${known[1]}`, { lng })) ? known[1] : HELPER_CODES[known[0]][1];
  return new ControlError(known[0], key, {}, code, detail);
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

const lineHead = (line: string): string => /^[~+-]?\t*(?:\d+ )?/.exec(line)![0];

/** A tree line with its text redacted; its diff sign, indent and number stay as they are. The helper writes a value's
 *  line break as `\n`, so the text is read with each as a break too, and what either reading hides is hidden. */
function redactedLine(line: string): string {
  const head = lineHead(line), text = line.slice(head.length), out = redactText(text);
  if (!text.includes('\\n')) return head + out;
  return head + hideAlso(text, out, redactText(text.replaceAll('\\n', '\n')).replaceAll('\n', '\\n'));
}

/** The tree's lines with what a private key block or PuTTY key file spans of each line's text one marker: line by line
 *  only its BEGIN or PuTTY-User-Key-File line would be found, and its body and END or Private-MAC line would stay. */
function keyBlocksMasked(tree: string): string[] {
  const lines = tree.split('\n');
  const found = [...tree.matchAll(PRIVATE_KEY), ...tree.matchAll(PUTTY_KEY)]
    .map((m) => [m.index, m.index + m[0].length] as [number, number]).sort((a, b) => a[0] - b[0]);
  // One block may stand inside another; each stretch is masked once.
  const blocks: [number, number][] = [];
  for (const [s, e] of found) {
    const top = blocks[blocks.length - 1];
    if (top !== undefined && s <= top[1]) top[1] = Math.max(top[1], e);
    else blocks.push([s, e]);
  }
  if (blocks.length === 0) return lines;
  let pos = 0;
  return lines.map((line) => {
    const start = pos, from = start + lineHead(line).length, end = start + line.length;
    pos = end + 1;
    let out = '', at = start;
    for (const [s, e] of blocks) {
      if (e <= from || s >= end) continue;
      out += tree.slice(at, Math.max(s, from)) + '[已遮蔽:私钥]';
      at = Math.min(e, end);
    }
    return out + tree.slice(at, end);
  });
}

/** `control.observe`'s text tree and what the user points at, as `desktop_observe` gives them; text redacted and only when asked. */
export function observedTree(r: Record<string, unknown>, text: boolean): Record<string, unknown> {
  const selected = text ? nullableText(r.selected_text) : null;
  return {
    // Redacted line by line and not cut: safeText's 512 characters would drop most lines, and a redaction that ran across
    // a line's start would take its number, which control.act addresses it by.
    tree: typeof r.tree === 'string' ? keyBlocksMasked(r.tree).map(redactedLine).join('\n') : '',
    mode: r.mode === 'diff' ? 'diff' : 'full',
    lines: Number.isInteger(r.lines) && (r.lines as number) >= 0 ? r.lines : 0,
    truncated: r.truncated === true,
    focused: nullableText(r.focused),
    selected_text: selected === null ? null : safeText(selected),
    pointer: nullableText(r.pointer),
  };
}

/** A tree line that is a progress or busy indicator (the helpers' AXProgressIndicator and AXBusyIndicator, Windows' ProgressBar),
 *  other than one a diff gives as gone. In a diff an indicator that was already there and did not change has no line. */
const BUSY_LINE = /^[~+]?\t*(?:\d+ )?(?:progress|busy) indicator\b/mu;

export const showsBusy = (tree: string): boolean => BUSY_LINE.test(tree);

/** Two reads of one window against the same `previous` that give the same tree. */
export const sameRead = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
  ['tree', 'mode', 'lines', 'truncated', 'focused'].every((k) => a[k] === b[k]);

/** One running app as `apps.running` gives it: `exe` is a Windows program's file name, which a packaged app's id does not
 *  hold; `regular`: it has a window the taskbar shows, or a Dock icon. */
export interface RunningApp { pid: number; name: string | null; appId: string; exe: string | null; launchedAt: number; regular: boolean }

export function decodeApps(result: Record<string, unknown>): RunningApp[] {
  const apps = Array.isArray(result.apps) ? result.apps.map(asObject) : [];
  return apps.filter((a): a is Record<string, unknown> => a !== null && Number.isInteger(a.pid)).map((a) => ({
    pid: a.pid as number, name: typeof a.name === 'string' ? a.name : null, appId: typeof a.app_id === 'string' ? a.app_id : '',
    exe: typeof a.path === 'string' ? /[^\\]+\.exe$/iu.exec(a.path)?.[0] ?? null : null,
    launchedAt: typeof a.launched_at === 'number' ? a.launched_at : 0, regular: a.regular === true,
  }));
}

/** The apps `named` means, by app id, exe name or the name the user sees, in any case (`loose`); `exact`: those of them with
 *  the app id as given. */
function namedApps(apps: readonly RunningApp[], named: string): { exact: readonly RunningApp[]; loose: readonly RunningApp[] } {
  const wanted = named.toLowerCase();
  const loose = apps.filter((a) => [a.appId, a.exe, a.name].some((n) => n?.toLowerCase() === wanted));
  return { exact: loose.filter((a) => a.appId === named), loose };
}

/** The choice of app: by pid and `bundle` (`namedApps`), never this shell's own processes, exactly one; of an app's several
 *  processes, the one with its windows, the app id as given first. A refusal names no app that runs. */
export function chooseApp(apps: readonly RunningApp[], pid: number | null, bundle: string | null, ownPids: readonly number[]): RunningApp {
  if (pid === null && bundle === null) throw new ControlError('target_ambiguous', 'targetRunningApp');
  const running = apps.filter((a) => a.appId !== '' && !ownPids.includes(a.pid) && (pid === null || a.pid === pid));
  const { exact, loose } = bundle === null ? { exact: running, loose: running } : namedApps(running, bundle);
  const found = [exact.filter((a) => a.regular), loose.filter((a) => a.regular), exact, loose].find((l) => l.length > 0) ?? [];
  if (found.length === 1) return found[0];
  if (found.length > 0 || bundle === null) throw new ControlError('target_ambiguous', 'targetAmbiguous');
  throw new ControlError('target_ambiguous', 'targetNotFound', { app: bundle });
}

/** The other windows of `listed` the user may not tell from `windowId`: of the same app (its process, or its app id) with the
 *  same title, an empty one too, or a title that cannot be read on either. */
export function lookalikes(listed: readonly RawWindow[], windowId: number): RawWindow[] {
  const w = listed.find((x) => x.windowId === windowId);
  if (w === undefined) return [];
  return listed.filter((x) => x.windowId !== windowId && (x.pid === w.pid || (w.appId !== null && x.appId === w.appId))
    && (x.title === w.title || x.title === null || w.title === null));
}

/** What control's reads are judged by besides the window: capture-rules' ReadState for `control`. */
export type ControlReadState = Extract<ReadState, { purpose: 'control' }>;

/** The screen as `attention.sample` gives it; a helper that does not answer counts as secure input. */
export function controlScreen(r: HelperAnswer<'attention.sample'>): { secureInput: boolean; locked: boolean } {
  return { secureInput: !r.ok || r.result.secure_input !== false || typeof r.result.locked !== 'boolean', locked: r.ok && r.result.locked === true };
}

/** readGate for reading `app`'s window titled `title`, as the refusal agentd is given. `title` is the window's CG title,
 *  null when it cannot be read (no Screen Recording): while any title rule exists such a window is refused, since the AX
 *  observation would still read it. `title` undefined: no window is chosen yet; `hides` reads an empty title as it reads
 *  none, so only the app's rules hold. */
export function controlRefusal(app: RunningApp, title: string | null | undefined, secureInput: boolean, s: ControlReadState): ControlError | null {
  const window = { app: app.name, bundleId: app.appId, pid: app.pid, windowId: null, title: title === undefined ? '' : title, urlHost: null };
  // A packaged app's id is its AUMID: an exclusion by its exe name, the id form of a plain program, holds for it too.
  const byExe = app.exe !== null && hides({ ...s.rules, mode: 'deny' }, { ...window, bundleId: app.exe.toLowerCase() }, s.ownPids);
  // Browsers are refused before their private state would matter: a packaged one by its exe name too.
  const browser = app.exe !== null && isBrowser(app.exe.toLowerCase()) ? { ...window, bundleId: app.exe.toLowerCase() } : window;
  switch (readGate({ window: browser, incognito: false, secureInput }, s).refusal ?? (byExe ? 'blacklisted' : null)) {
    case null: return null;
    case 'disabled': return new ControlError('disabled', 'readOff');
    case 'browser_driver_required': return new ControlError('browser_driver_required', 'browserUnsupported');
    case 'secure_input': return new ControlError('secure_input', 'secureInput');
    case 'screen_off': return new ControlError('screen_locked', 'screenLocked');
    default: return new ControlError('blacklisted', title === undefined ? 'appExcluded' : title === null ? 'titleUnreadable' : 'titleExcluded');
  }
}
