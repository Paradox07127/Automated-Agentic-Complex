// Computer control's rules: what the plug-ins allow, the socket request and answer shapes, and what each request asks of
// the platform helper.
import spec from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import type { HelperResults } from './ops.generated.ts';
import { hideAlso, hides, isBrowser, PRIVATE_KEY, PUTTY_KEY, type RawWindow, type Rect, redactText } from './attention.ts';
import { readGate, type ReadState } from './capture-rules.ts';
import { i18n, tKey } from './i18n.ts';
import { cut } from './json.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

export type ControlPermission = 'observation' | 'text' | 'image' | 'control';

/** What config.json allows now: `read` (observe, read values) while screen_reading or computer_use is on, `act` while
 *  computer_use is on, `images` (a window's picture beside its controls) while share_screenshots is on. Turning a plug-in on is the user's consent; no window is asked for again. */
export interface ControlEnabled { read: boolean; act: boolean; images: boolean }

/** One exact window of one process generation, with its geometry. */
export interface ControlTarget { bundleId: string; pid: number; windowId: number; launchedAt: number; frame: Rect }

export const sameTarget = (a: ControlTarget, b: ControlTarget): boolean =>
  a.bundleId === b.bundleId && a.pid === b.pid && a.windowId === b.windowId && a.launchedAt === b.launchedAt;

export const sameFrame = ({ frame: a }: ControlTarget, { frame: b }: ControlTarget): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** A desktop tool's refusal: `message` is the Chinese text the agent reads, with the helper's own reason after it when it
 *  gave one; `shown()` the Chinese text alone in the display language. */
export class ControlError extends Error {
  readonly code: string;
  /** The helper's own code, when the helper refused (`helperFailure`). */
  readonly helperCode: string | null;
  /** The helper's own English reason. */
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
  selectUnsupported: 'control.failed', userStopped: 'controlError.actionStopped',
};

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

/** Protocol.ts `ComputerUseState` of `computerUse.state` and `computerUse.onState`. */
export function computerUseState(active: boolean, on: ControlEnabled): { granted: ControlPermission[]; active: boolean } {
  return { granted: [...(on.read ? ['observation', 'text'] as const : []), ...(on.read && on.images ? ['image'] as const : []),
    ...(on.act ? ['control'] as const : [])], active };
}

/** Text for the card, its secrets masked: whitespace runs become one space, and past `limit` code points it ends in an ellipsis. */
export function displayText(raw: string, limit: number): string {
  const safe = redactText(raw).replace(/\s+/gu, ' ').trim(), points = [...safe];
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : safe;
}

// ---- The socket's requests and answers (docs/architecture/tool-gateway.md)

const PIPE_PREFIX = '\\\\.\\pipe\\';

/** Path of the 0600 per-launch auth token file for `endpoint`: beside a Unix socket (`<base>.token`),
 *  or under `<localAppData>\Agentic Complex\run\<pipeName>.token` for a Windows named pipe. */
export function controlTokenPath(endpoint: string, localAppData: string): string {
  if (endpoint.slice(0, PIPE_PREFIX.length).toLowerCase() === PIPE_PREFIX) {
    const pipeName = endpoint.slice(PIPE_PREFIX.length);
    const base = localAppData.replace(/[\\/]+$/, '');
    return `${base}\\Agentic Complex\\run\\${pipeName}.token`;
  }
  return endpoint.endsWith('.sock') ? `${endpoint.slice(0, -5)}.token` : `${endpoint}.token`;
}

/** A `control.request` event's request (the helper took its token off). agentd checked `params` against its tool's schema
 *  (tool_gateway/computer_use.py `validate`). */
export interface ControlRequest {
  id: unknown;
  method: string;
  sessionId: string;
  params: Record<string, unknown>;
}

/** null without a method or a session. */
export function decodeRequest(raw: unknown): ControlRequest | null {
  const o = asObject(raw);
  if (typeof o?.method !== 'string' || typeof o.session_id !== 'string' || o.session_id === '') return null;
  return { id: o.id, method: o.method, sessionId: o.session_id, params: asObject(o.params) ?? {} };
}

export type ControlResponse = { id: unknown; result: Record<string, unknown> } | { id: unknown; error: { code: string; message: string; dispatched?: false } };

export const okResponse = (id: unknown, result: Record<string, unknown>): ControlResponse => ({ id, result });

export const errorResponse = (id: unknown, code: string, message: string): ControlResponse => ({ id, error: { code, message } });

/** `desktop_act`'s actions, control.act's: both helpers send their mouse and key input tagged so their input watch skips it. */
export const ACTIONS: readonly string[] = spec.ops['control.act'].params.properties.action.enum;
/** The actions at a point of the window, which need the window where it was observed. */
export const POINT_ACTIONS: readonly string[] = ['click', 'scroll', 'right_click', 'double_click', 'drag'];
/** After an act the window is read at once and then every `SETTLE_STEP_MS` until two reads in a row match, for at most
 *  `SETTLE_MAX_MS`, or `SETTLE_BUSY_MAX_MS` while the last read shows a busy indicator (`showsBusy`). */
export const SETTLE_STEP_MS = 300;
export const SETTLE_MAX_MS = 1000;
export const SETTLE_BUSY_MAX_MS = 5000;
/** Before the second read of an app that did not answer AX in time: the Mac helper reads no AX of that app for 2 s after. */
export const AX_RETRY_MS = 2200;
/** Independent deadlines. A later move must never shorten the quiet time of a click. */
export const USER_QUIET_MS = { move: 180, key: 600, click: 800 } as const;
export const DRIVER = 'agentic-complex-native-ax-v1';

/** The most a scroll moves, either way. */
const SCROLL_MAX = 600;

/** `control.act`'s params for a `desktop_act` on a snapshot whose window has `frame`; `elementKnown`: its element_id is one of
 *  the snapshot. Throws for an element or a point the window has not got. */
export function actParams(snapshotId: string, action: string, params: Record<string, unknown>, frame: Rect, elementKnown: boolean): Record<string, unknown> {
  const act = { snapshot_id: snapshotId, action };
  if (POINT_ACTIONS.includes(action)) {
    const point = (x: unknown, y: unknown) => {
      if (typeof x !== 'number' || typeof y !== 'number' || !(x >= 0 && y >= 0 && x < frame.width && y < frame.height)) {
        throw new ControlError('invalid_point', 'pointOutside');
      }
      return { x, y };
    };
    const at = { ...act, ...point(params.x, params.y) };
    if (action === 'scroll') return { ...at, delta_y: Math.max(-SCROLL_MAX, Math.min(SCROLL_MAX, params.delta_y as number)) };
    if (action !== 'drag') return at;
    const to = point(params.to_x, params.to_y);
    return { ...at, to_x: to.x, to_y: to.y };
  }
  const { element_id, text, key, modifiers = [], start, length } = params;
  if (!elementKnown) {
    if (action === 'press') throw new ControlError('element_required', 'clickNeedsElement');
    if (action === 'set_value' || action === 'type') throw new ControlError('invalid_text', 'textNeedsElement');
    if (action === 'select' || element_id !== undefined) throw new ControlError('element_required', 'elementGone');
  }
  return { ...act, ...(element_id !== undefined && { element_id }), ...(text !== undefined && { text }),
    ...(action === 'key' && { key, modifiers }), ...(start !== undefined && { start, length }) };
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
  elevated_window: ['elevated_window', 'elevatedWindow'],
  own_shortcut: ['action_refused', 'actionRefused'],
  wheel_route: ['action_refused', 'actionRefused'],
  // The secure desktop (a UAC prompt) is up: macOS refuses the same case as secure input.
  desktop_unavailable: ['secure_input', 'secureInput'],
  // layout_changed stays `native_error`: part of the text may have gone out.
};

/** `message`: the helper's error message, its own fixed English words that never hold what it read. */
export function helperFailure(code: string, message: string): ControlError {
  const [known, key] = HELPER_CODES[code] ?? ['native_error', 'nativeFailed'];
  return new ControlError(known, key, {}, code, message.trim() || null);
}

export function targetJSON(t: ControlTarget): Record<string, unknown> {
  return { bundle_id: t.bundleId, pid: t.pid, window_id: t.windowId, process_generation: t.launchedAt,
    bounds: { x: t.frame.x, y: t.frame.y, width: t.frame.width, height: t.frame.height } };
}

/** Redacted, at most 512 characters. */
export const safeText = (s: string): string => cut(redactText(s), 512);

type Observed = HelperResults['control.observe'];

/** `control.observe`'s elements as `desktop_observe` gives them: the line's id, role, state and place, no text. */
export const observedElements = (r: Observed) => r.elements.map(({ element_id, role, enabled, bounds, actions }) =>
  ({ element_id, role, enabled, ...(bounds && { bounds }), actions: actions.filter((a) => a === 'AXPress') }));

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
export const observedTree = (r: Observed, text: boolean) => ({
  // Redacted line by line and not cut: safeText's 512 characters would drop most lines, and a redaction that ran across
  // a line's start would take its number, which control.act addresses it by.
  tree: keyBlocksMasked(r.tree).map(redactedLine).join('\n'),
  mode: r.mode, lines: r.lines, truncated: r.truncated, focused: r.focused,
  selected_text: text && r.selected_text !== null ? safeText(r.selected_text) : null,
  pointer: r.pointer,
});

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

export const decodeApps = (result: HelperResults['apps.running']): RunningApp[] => result.apps.map((a) => ({
  pid: a.pid, name: a.name, appId: a.app_id ?? '', exe: /[^\\]+\.exe$/iu.exec(a.path ?? '')?.[0] ?? null,
  launchedAt: a.launched_at ?? 0, regular: a.regular === true,
}));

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
