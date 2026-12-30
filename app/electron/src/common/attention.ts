// The attention heartbeat's rules: the platform helper's `attention.sample` reading in, the body of agentd's `POST /user/coarse` and the derived scene state out.
import { asObject, finiteNumber } from '../../../../protocol/ui-bridge/values.mts';
import type { C12AudioClient, C12InputCounters, C12InputIdles, HelperResults } from './ops.generated.ts';
import type { Box } from './c3.ts';
import { contains } from './capture.ts';
import type { HelperAnswer, HelperPort } from './push-to-talk.ts';

/** `attention.sample`'s result. */
export type RawAttention = HelperResults['attention.sample'];

export interface Rect { x: number; y: number; width: number; height: number }

export interface AttentionWindow {
  app: string | null;
  bundleId: string | null;
  pid: number | null;
  windowId: number | null;
  title: string | null;
  urlHost: string | null;
  /** The program's file name on Windows, where a packaged app's id names none; null when unknown. */
  exe?: string | null;
  /** `LSApplicationCategoryType` of the owning app. */
  category?: string | null;
}

/** AX role and subrole of the window that holds the focused element. */
interface FocusWindow { role: string | null; subrole: string | null }

/** Only counts and idle seconds; never a key code. */
interface InputSnapshot {
  idles: C12InputIdles;
  keys10s: number;
  keys60s: number;
  switches60s: number;
}

export type PresenceEdge = 'lock' | 'unlock' | 'sleep' | 'wake';

/** Null leaves an optional field out of the heartbeat. */
export interface AttentionSample {
  ts: number;
  front: AttentionWindow | null;
  /** null: the front window is a browser whose incognito state couldn't be read. */
  frontIncognito: boolean | null;
  mouse: AttentionWindow | null;
  /** null: the helper had no reading, which is no input. */
  idleSeconds: number | null;
  locked: boolean;
  asleep: boolean;
  focusRole: string | null;
  secureInput: boolean;
  fullscreen: boolean | null;
  cameraActive: boolean | null;
  micActive: boolean | null;
  /** A call app records. */
  callApp: boolean | null;
  userSpeaking: boolean | null;
  focusWindow: FocusWindow | null;
  input: InputSnapshot | null;
  frontAudioOut: boolean | null;
  frontVideo: boolean | null;
  frontGpu: number | null;
  screenCaptured: boolean | null;
  /** null: the helper did not read it. */
  screenMode: RawAttention['screen_mode'];
  /** The front window's bounds in helper (CG global) coordinates; not sent to agentd. */
  frontBounds: Rect | null;
}

// The Chromium, Firefox and WebKit browsers in common use, with their beta and developer channels: a browser missing here
// counts as an app whose windows are known not private. The Windows ids are lower-case executable names; a
// Store-packaged browser has an AUMID instead, which starts with its package's name (PACKAGED_BROWSER).
const BROWSERS = new Set([
  'com.apple.Safari', 'com.apple.SafariTechnologyPreview', 'com.kagi.kagimacOS',
  'com.google.Chrome', 'com.google.Chrome.beta', 'com.google.Chrome.dev', 'com.google.Chrome.canary', 'org.chromium.Chromium',
  'com.microsoft.edgemac', 'com.microsoft.edgemac.Beta', 'com.microsoft.edgemac.Dev', 'com.microsoft.edgemac.Canary',
  'com.brave.Browser', 'com.brave.Browser.beta', 'com.brave.Browser.nightly', 'company.thebrowser.Browser',
  'company.thebrowser.dia', 'com.vivaldi.Vivaldi', 'com.operasoftware.Opera', 'com.operasoftware.OperaGX',
  'com.duckduckgo.macos.browser', 'ru.yandex.desktop.yandex-browser',
  'org.mozilla.firefox', 'org.mozilla.firefoxdeveloperedition', 'org.mozilla.nightly', 'org.torproject.torbrowser',
  'app.zen-browser.zen', 'net.waterfox.waterfox', 'io.gitlab.librewolf-community',
  'chrome.exe', 'msedge.exe', 'brave.exe', 'arc.exe', 'vivaldi.exe', 'opera.exe', 'browser.exe', '360se.exe',
  '360chrome.exe', 'qqbrowser.exe', 'sogouexplorer.exe', 'firefox.exe', 'waterfox.exe', 'librewolf.exe', 'zen.exe',
  'floorp.exe',
]);
const PACKAGED_BROWSER = /^(Mozilla\.(Mozilla)?Firefox|TheBrowserCompany\.|DuckDuckGo\.DesktopBrowser)[^!]*!/;

export function isBrowser(bundleId: string | null | undefined): boolean {
  return bundleId != null && (BROWSERS.has(bundleId) || PACKAGED_BROWSER.test(bundleId));
}

/** An app as the helper names it: `exe` is its program's file name on Windows, where a packaged app's id names none. */
export interface WindowApp { appId: string | null; exe?: string | null }

/** The browser `app` is, a packaged one by its program's name; undefined when it is none. */
export function browserOf(app: WindowApp): string | null | undefined {
  return [app.appId, app.exe?.toLowerCase()].find(isBrowser);
}

/** A browser, or a Windows packaged app (its id is an AUMID, `PackageFamilyName!AppId`) whose program is not known, which may
 *  be one. Its windows are not known to be non-private unless the browser says so. */
export function mayBePrivate(appId: string | null, exe: string | null | undefined): boolean {
  return browserOf({ appId, exe }) !== undefined || (exe == null && appId !== null && appId.includes('!'));
}

/** `<agentd_state_dir>/blacklist.json`, matched as agentd's blacklist.py does. */
export interface BlacklistRules {
  /** The file cannot be read, or holds a list of an earlier version that named the only windows to read: every window is hidden. */
  all: boolean;
  bundles: ReadonlySet<string>;
  /** Folded app names. */
  names: ReadonlySet<string>;
  /** Folded domains. */
  domains: readonly string[];
  /** Folded texts; '' is in every title. */
  titles: readonly string[];
}

export const HIDE_ALL: BlacklistRules = { all: true, bundles: new Set(), names: new Set(), domains: [], titles: [] };

/** The Companion's own bundle, hidden whatever the blacklist file says. */
const OWN_BUNDLES: readonly string[] = ['local.agenticcomplex.companion'];

/** Python's str.casefold, as blacklist.py folds: equal exactly when the casefolded strings are (ß and ẞ fold as ss, ı
 *  stays apart from i). */
const fold = (s: string) => Array.from(s, (c) => (c === 'ı' ? c : c.toLowerCase().toUpperCase().toLowerCase())).join('');

/** A title or a title rule folded; a rule may name a Windows path with either slash. */
const foldTitle = (s: string) => fold(s).replaceAll('\\', '/');

const FIELDS = ['bundle_ids', 'app_names', 'domains', 'titles', 'title_patterns'] as const;

export function parseBlacklist(json: unknown): BlacklistRules {
  const o = asObject(json);
  if (o === null || (o.mode !== undefined && o.mode !== 'deny')) return HIDE_ALL;
  const lists = FIELDS.map((field) => o[field] === undefined ? [] : o[field]);
  if (!lists.every((v): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string'))) return HIDE_ALL;
  const [bundles, names, domains, titles, patterns] = lists;
  return { all: false, bundles: new Set(bundles), names: new Set(names.map(fold)), domains: domains.map(fold),
    // A pattern of an earlier version hides every window until the user has written it again.
    titles: [...titles.map(foldTitle), ...(patterns.length > 0 ? [''] : [])] };
}

export const NO_ENTRIES: BlacklistRules = { all: false, bundles: new Set(), names: new Set(), domains: [], titles: [] };

/** Only the user's own entries of the file, without the built-in ones agentd names in `defaults_offered` unless `user_added` has them too: what a collaboration hides.
 *  A file that cannot be read has none. */
export function parseUserEntries(json: unknown): BlacklistRules {
  const file = asObject(json), offered = asObject(file?.defaults_offered), own = asObject(file?.user_added);
  const entries = (['bundle_ids', 'app_names', 'domains'] as const).map((field) => {
    const all = file?.[field], builtIn = [offered?.[field]].flat(), added = [own?.[field]].flat();
    return [field, Array.isArray(all) ? all.filter((entry) => !builtIn.includes(entry) || added.includes(entry)) : all];
  });
  const rules = parseBlacklist({ ...Object.fromEntries(entries), titles: file?.titles });
  return rules.all ? NO_ENTRIES : rules;
}

/** `host` folded: it is one of `domains` or a subdomain of one. */
const under = (host: string, domains: readonly string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`));

/** A window of this shell (`ownPids`) or of the Companion bundle. */
function own(w: AttentionWindow, ownPids: readonly number[]): boolean {
  return (w.pid !== null && ownPids.includes(w.pid)) || OWN_BUNDLES.includes(w.bundleId ?? '');
}

/** `ownPids`: this shell's processes, which are hidden before any rule. */
export function hides(rules: BlacklistRules, w: AttentionWindow, ownPids: readonly number[]): boolean {
  return rules.all || own(w, ownPids) || listed(rules, w);
}

/** Whether an entry of `rules` names the window. */
export function listed(rules: BlacklistRules, w: AttentionWindow): boolean {
  if (w.bundleId !== null && rules.bundles.has(w.bundleId)) return true;
  if (w.exe != null && rules.bundles.has(w.exe.toLowerCase())) return true;
  if (w.app !== null && rules.names.has(fold(w.app))) return true;
  // Folded and without its root dot, as blacklist.py's normal_host.
  if (w.urlHost !== null && w.urlHost !== '' && under(fold(w.urlHost).replace(/\.$/, ''), rules.domains)) return true;
  const title = foldTitle(w.title ?? '');
  return rules.titles.some((t) => title.includes(t));
}

/** `screenModeDecides` (the platform's `screenModeDecidesFullscreen`): Windows's helper tells a maximized window from a
 *  fullscreen one, which bounds alone cannot where no taskbar is shown. Without a screen_mode the bounds decide. */
function fullscreen(bounds: Rect | null, mode: RawAttention['screen_mode'], displays: readonly Rect[], screenModeDecides: boolean): boolean {
  if (screenModeDecides && mode !== null) return mode === 'fullscreen' || mode === 'exclusive';
  // A zoomed window leaves the menu bar out, so it doesn't count.
  return bounds !== null && displays.some((d) => contains(bounds, d));
}

/** Whether the front process plays audio, null when unknown. */
function frontAudioOut(clients: readonly C12AudioClient[], frontPid: number): boolean | null {
  const states = clients.filter((c) => c.pid === frontPid).map((c) => c.running_output);
  return states.includes(true) || (states.includes(null) ? null : false);
}

/** The indicator stays up this long (s) after the mic or camera stops. */
const INDICATOR_LINGER = 3;

/** Whether the screen is captured, with the memory of when the mic and camera were first seen stopped and of the value
 *  from before our own capture. `ts` is when the indicator and devices were read, in Unix seconds. */
export class CaptureTracker {
  private inUse = false;
  /** The first read with both stopped after a use: they may have stopped just before it. Null before any use. */
  private stoppedAt: number | null = null;
  private last: boolean | null = null;

  update(ts: number, indicatorShown: boolean | null, micActive: boolean | null, cameraActive: boolean | null,
    ownCaptureRecent: boolean): boolean | null {
    if (micActive === true || cameraActive === true) this.inUse = true;
    else if (this.inUse && micActive === false && cameraActive === false) {
      this.inUse = false;
      this.stoppedAt = ts;
    }
    if (ownCaptureRecent) return this.last;
    if (indicatorShown === null) this.last = null;
    else if (!indicatorShown) this.last = false;
    else if (micActive !== false || cameraActive !== false) this.last = null;
    else this.last = this.stoppedAt !== null && ts - this.stoppedAt < INDICATOR_LINGER ? null : true;
    return this.last;
  }
}

/** Seconds others than a call app must record and play before it counts as a call. */
const CALL_MIC_AFTER = 300;
/** macOS bundle ids and Windows app ids of call apps: their mic use is a call at once. avconferenced has it for FaceTime. */
const CALL_APPS = new Set(['us.zoom.xos', 'com.microsoft.teams2', 'com.microsoft.teams', 'com.apple.FaceTime', 'com.apple.avconferenced', 'com.tencent.meeting',
  'com.bytedance.macos.feishu', 'com.electron.lark', 'Cisco-Systems.Spark',
  'zoom.exe', 'ms-teams.exe', 'teams.exe', 'msteams', 'wemeetapp.exe', 'feishu.exe', 'lark.exe', 'webex.exe']);

/** A packaged app is looked up by its package name, the lower-case part of its AUMID before `_` (new Teams: package MSTeams,
 *  family MSTeams_8wekyb3d8bbwe, per Microsoft's new Teams deployment docs), as agentd's behavior._windows_id does. */
function isCallApp(bundleId: string): boolean {
  return [...CALL_APPS].some((id) => bundleId === id || bundleId.startsWith(`${id}.`)) || (bundleId.includes('!') && CALL_APPS.has(bundleId.toLowerCase().split('!')[0].split('_')[0]));
}

const callAppRecords = (clients: readonly C12AudioClient[] | null): boolean | null =>
  clients && clients.some((a) => a.running_input && a.app_id !== null && isCallApp(a.app_id));

/** Whether the mic is in a call: a call app records, from whichever microphone, or another program has recorded and played
 *  sound for CALL_MIC_AFTER, as a call in a browser does and voice input does not. `mic_active` is null while this shell
 *  records: the clients tell of the others then. Times in Unix seconds. */
export class CallMic {
  private since: number | null = null;
  /** Another program records. */
  others = false;

  update(ts: number, micActive: boolean | null, clients: readonly C12AudioClient[] | null, ownPids: readonly number[]): boolean | null {
    const others = clients?.filter((a) => a.running_input && !ownPids.includes(a.pid)) ?? [];
    this.others = others.length > 0;
    const call = callAppRecords(clients) === true;
    // A browser may record in one process and play in another.
    const plays = (a: C12AudioClient) => clients!.some((c) => c.running_output && (c.pid === a.pid || (a.app_id !== null && c.app_id === a.app_id)));
    if (micActive === false || !others.some(plays)) {
      this.since = null;
      return call || (micActive === null ? null : false);
    }
    this.since ??= ts;
    return call || ts - this.since >= CALL_MIC_AFTER;
  }
}

/** Sliding counts over the last 60 s, from key counter deltas between samples and front bundle changes. */
export class InputActivity {
  private lastKeys: number | null = null;
  private lastTs = 0;
  private lastBundle: string | null = null;
  private steps: { ts: number; keys: number; switches: number }[] = [];

  /** A null bundle (no front app) is skipped, so A, none, A is not a switch. Counters are UInt32s that wrap. The helper's
   *  counters run while nothing records, so a step over a gap longer than the shortest window starts a fresh baseline. */
  record(ts: number, { keys }: C12InputCounters, frontBundleId: string | null, idles: C12InputIdles): InputSnapshot {
    const step = { ts, keys: this.lastKeys !== null && ts - this.lastTs <= 10 ? (keys - this.lastKeys) >>> 0 : 0, switches: 0 };
    this.lastKeys = keys;
    this.lastTs = ts;
    if (frontBundleId !== null) {
      if (this.lastBundle !== null && this.lastBundle !== frontBundleId) step.switches = 1;
      this.lastBundle = frontBundleId;
    }
    this.steps = this.steps.filter((s) => ts - s.ts < 60);
    this.steps.push(step);
    const sum = (window: number, key: 'keys' | 'switches') =>
      this.steps.filter((s) => ts - s.ts < window).reduce((n, s) => n + s[key], 0);
    return { idles, keys10s: sum(10, 'keys'), keys60s: sum(60, 'keys'), switches60s: sum(60, 'switches') };
  }
}

/** A system wake may precede display wake: asleep until both have resumed. */
export class AttentionSleepState {
  private system = false;
  private display = false;

  get asleep(): boolean {
    return this.system || this.display;
  }

  update(change: { system?: boolean; display?: boolean }): PresenceEdge | null {
    const was = this.asleep;
    if (change.system !== undefined) this.system = change.system;
    if (change.display !== undefined) this.display = change.display;
    if (was === this.asleep) return null;
    return this.asleep ? 'sleep' : 'wake';
  }
}

/** Whether an edge is new: a repeat of the last one on its pair within 2 s is not, as when a notification and the lock
 *  read report the same lock. */
export class PresenceEdges {
  private readonly last = new Map<boolean, { edge: PresenceEdge; ts: number }>();

  observe(edge: PresenceEdge, ts: number): boolean {
    const lockPair = edge === 'lock' || edge === 'unlock', last = this.last.get(lockPair);
    if (last !== undefined && last.edge === edge && ts - last.ts < 2) return false;
    this.last.set(lockPair, { edge, ts });
    return true;
  }
}

export interface RawWindow { windowId: number; pid: number; bounds: Rect; title: string | null; appName: string | null; appId: string | null; exe?: string | null }

export function decodeRect(v: unknown): Rect | null {
  const o = asObject(v);
  if (!o) return null;
  const [x, y, width, height] = [finiteNumber(o.x), finiteNumber(o.y), finiteNumber(o.width), finiteNumber(o.height)];
  return x === null || y === null || width === null || height === null ? null : { x, y, width, height };
}

/** `attention.sample` by `ask`, asked once more when the helper does not know whether input is secure (`secure_input`
 *  null) and the caller still needs it. */
export async function sampleKnown(ask: () => Promise<HelperAnswer<'attention.sample'>>,
  retry?: (first: RawAttention) => boolean): Promise<HelperAnswer<'attention.sample'>> {
  const first = await ask();
  return first.ok && first.result.secure_input === null && (retry?.(first.result) ?? true) ? ask() : first;
}

/** The browsers that tell a private window apart. */
const ASKED = new Set(['com.google.Chrome', 'chrome.exe', 'msedge.exe']);

/** Whether the background asks this browser for its front tab. Any other one is not read. */
export function browserAsks(bundleId: string | null): boolean {
  return bundleId !== null && ASKED.has(bundleId);
}

/** An app that is not mayBePrivate is known not incognito; another browser, a packaged app of an unknown
 *  program, or a tab that could not be read (no Automation grant, an error), is unknown. `reply` is the `browser.front_tab` answer,
 *  null when not asked; it tells about window `windowId` only when it names that window. */
export function browserState(app: WindowApp, reply: HelperAnswer<'browser.front_tab'> | null, windowId: number | null): { host: string | null; incognito: boolean | null } {
  if (!mayBePrivate(app.appId, app.exe)) return { host: null, incognito: false };
  if (reply === null || !reply.ok) return { host: null, incognito: null };
  if (windowId === null || reply.result.window_id !== windowId) return { host: null, incognito: null };
  return { host: normalHost(reply.result.url_host), incognito: reply.result.incognito };
}

/** The index of the window whose page `windows[i]` shows, in a list from front to back: itself, but for a window without a title that
 *  a browser puts over its page (a drop-down list, a zoom bubble, suggestions) the next titled one of that browser behind it that it touches. */
export function pageOwner(windows: readonly { pid: number; bounds: Rect; title: string | null; appId: string | null; exe?: string | null }[], i: number): number {
  const w = windows[i];
  if (w.title || browserOf({ appId: w.appId, exe: w.exe ?? null }) == null) return i;
  const touches = ({ x, y, width, height }: Rect) => x <= w.bounds.x + w.bounds.width && w.bounds.x <= x + width && y <= w.bounds.y + w.bounds.height && w.bounds.y <= y + height;
  const owner = windows.findIndex((v, j) => j > i && v.pid === w.pid && !!v.title && touches(v.bounds));
  return owner < 0 ? i : owner;
}

/** The page a window shows: its site ('' for a page without one, null when it could not be read) and whether the window is private. */
export interface Tab { host: string | null; incognito: boolean | null }

/** The page of one window, for what the user asked for (a collaboration or an act). Any browser is asked; an app that is none
 *  has no page. */
export async function windowTab(helper: HelperPort, app: WindowApp, windowId: number, signal?: AbortSignal): Promise<Tab> {
  const browser = browserOf(app);
  if (browser == null) return { host: null, incognito: mayBePrivate(app.appId, app.exe) ? null : false };
  const r = await helper.request('browser.front_tab', { app_id: browser, window_id: windowId }, signal);
  if (!r.ok || r.result.window_id !== windowId) return { host: null, incognito: null };
  return { host: r.result.url_host === '' ? '' : normalHost(r.result.url_host), incognito: r.result.incognito };
}

/** The form agentd stores domains in and matches hosts by: the lower-case IDNA A-label without its root dot. An address
 *  bar can show the Unicode form. Null when it is no host. */
function normalHost(host: string | null): string | null {
  if (host === null) return null;
  try {
    return new URL(`http://${host}`).hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

/** What the sample needs besides the helper's reading. */
interface SampleContext {
  browser: { host: string | null; incognito: boolean | null };
  /** `screens.list` frames, in helper coordinates. */
  displays: readonly Rect[];
  asleep: boolean;
  userSpeaking: boolean | null;
  input: InputSnapshot | null;
  screenCaptured: boolean | null;
  screenModeDecides: boolean;
}

/** The front window's title: the AX title of the focused window comes before the CG window name. */
export function frontTitle(front: NonNullable<RawAttention['front']>): string | null {
  return front.focused_window_title || (front.window?.title ?? null);
}

export function composeSample(raw: RawAttention, c: SampleContext): AttentionSample {
  const f = raw.front, m = raw.mouse_window;
  const frontBounds = f?.window?.bounds ?? null;
  return {
    ts: raw.ts,
    front: f && {
      app: f.name, bundleId: f.app_id, exe: f.exe, pid: f.pid, windowId: f.window?.window_id ?? null,
      // A window that may be incognito gets no title.
      title: mayBePrivate(f.app_id, f.exe) && c.browser.incognito !== false ? null : frontTitle(f),
      urlHost: c.browser.host, category: f.category,
    },
    frontIncognito: f ? c.browser.incognito : false,
    mouse: m && { app: m.app_name ?? null, bundleId: m.app_id ?? null, exe: m.exe, pid: m.pid, windowId: m.window_id, title: m.title ?? null, urlHost: null },
    idleSeconds: raw.idle_s, locked: raw.locked, asleep: c.asleep, focusRole: raw.focus_role, secureInput: raw.secure_input !== false,
    fullscreen: fullscreen(frontBounds, raw.screen_mode, c.displays, c.screenModeDecides),
    cameraActive: raw.camera_active, micActive: raw.mic_active, callApp: callAppRecords(raw.audio_clients), userSpeaking: c.userSpeaking,
    focusWindow: raw.focus_window_role === null && raw.focus_window_subrole === null ? null
      : { role: raw.focus_window_role, subrole: raw.focus_window_subrole },
    input: c.input,
    frontAudioOut: f && raw.audio_clients && frontAudioOut(raw.audio_clients, f.pid),
    frontVideo: f && raw.video_pids && raw.video_pids.includes(f.pid),
    frontGpu: f && raw.front_gpu_busy,
    screenCaptured: c.screenCaptured, screenMode: raw.screen_mode, frontBounds,
  };
}

/** Observation stores have one app id. Neither an AUMID nor a Windows file name can contain "|". */
export function observationAppId(w: AttentionWindow): string | null {
  return w.bundleId?.includes('!') && w.exe ? `${w.bundleId}|${w.exe.toLowerCase()}` : w.bundleId;
}

/** The `window` part of a beat, sent only while screen awareness is on. agentd rejects a non-object `front`, so a missing front
 *  window is sent with every field null. Her own front window is hidden like a blacklisted one, with `own: true` so agentd can tell them apart. agentd masks
 *  the title, and what every other body of the shell reads from the screen, before it keeps any. */
export function windowPart(s: AttentionSample, rules: BlacklistRules, ownPids: readonly number[]): Record<string, unknown> {
  const hidden = { app: '<hidden>' };
  let front: Record<string, unknown>;
  let hiddenFrontId: number | null = null;
  let focusWindow = s.focusWindow;
  if (s.front && (s.frontIncognito === true || hides(rules, s.front, ownPids))) {
    front = own(s.front, ownPids) ? { ...hidden, own: true } : hidden;
    hiddenFrontId = s.front.windowId;
    focusWindow = null;
  } else if (s.front && s.frontIncognito === null && mayBePrivate(s.front.bundleId, s.front.exe)) {
    // Incognito state unknown: only the app, as content capture blocks it as browser_unknown.
    front = { app: s.front.app, bundle_id: observationAppId(s.front) };
  } else {
    const w = s.front ?? { app: null, bundleId: null, pid: null, windowId: null, title: null, urlHost: null };
    front = { app: w.app, bundle_id: observationAppId(w), pid: w.pid, window_id: w.windowId, title: w.title, url_host: w.urlHost };
    if (w.category != null) front.category = w.category;
    if (s.secureInput) delete front.title;
  }
  let mouse: Record<string, unknown> | null = null;
  if (s.mouse) {
    const w = s.mouse;
    const hide = hides(rules, w, ownPids) || (hiddenFrontId !== null && w.windowId === hiddenFrontId);
    mouse = hide ? hidden : { app: w.app, bundle_id: observationAppId(w), pid: w.pid, window_id: w.windowId };
  }
  return { front, mouse, secure_input: s.secureInput, focus_window: focusWindow };
}

/** Body of `POST /user/coarse`, sent whether or not screen awareness is on: each key named here, so no app, window, title
 *  or text can get in but by `window`. `callMic` is CallMic's reading. */
export function coarseBeat(s: AttentionSample, callMic: boolean | null, edge: PresenceEdge | null,
  window: Record<string, unknown> | null): Record<string, unknown> {
  const i = s.input;
  return {
    ts: s.ts, idle_s: s.idleSeconds, locked: s.locked, asleep: s.asleep, edge, fullscreen: s.fullscreen, front_video: s.frontVideo,
    front_audio_out: s.frontAudioOut, front_gpu: s.frontGpu, camera_active: s.cameraActive, mic_active: callMic,
    screen_captured: s.screenCaptured, screen_mode: s.screenMode, user_speaking: s.userSpeaking,
    ...(i && { input: { key_idle_s: i.idles.key, keys_10s: i.keys10s, keys_60s: i.keys60s, switches_60s: i.switches60s,
      ...(window && { scroll_idle_s: i.idles.scroll, click_idle_s: i.idles.click }) } }),
    ...(window && { window }),
  };
}

/** C3's global y of a helper rect's top and height (main display's top left, y down), or of a point at height 0, which
 *  also takes a C3 point back; `mainHeight` is the main display's height. index.ts gives the one of its platform. */
export type HelperY = (top: number, height: number, mainHeight: number) => number;

/** macOS: C3 is in AppKit points, y up from the main display's bottom left. */
export const appKitY: HelperY = (top, height, mainHeight) => mainHeight - top - height;

/** Windows: C3 is in the helper's own physical pixels, y down. */
export const helperY: HelperY = (top) => top;

/** A rect in helper coordinates in C3 global points; `mainHeight` is the main display's height. */
export const fromHelper = (r: Rect, mainHeight: number, y: HelperY): Box => ({ x: r.x, y: y(r.y, r.height, mainHeight), w: r.width, h: r.height });

export interface ReflexState { kind: 'video' | 'game'; rect: Box }

/** "video" while the front app plays one, "game" for a games-category app or a fullscreen window with the GPU busy in 3 of
 *  the last 5 beats, as user_now.py's GPU_BUSY and GPU_MIN of GPU_BEATS; null otherwise. Rects in C3 global points. */
export class Reflex {
  static readonly GAME_GPU = 0.2;
  private busy: boolean[] = [];
  private readonly y: HelperY;

  constructor(y: HelperY) {
    this.y = y;
  }

  /** `videoRect`: `ax.video_rect` of the front app, in helper coordinates; null when not read or none. */
  update(s: AttentionSample, mainHeight: number | null, videoRect: Rect | null): ReflexState | null {
    this.busy = [...this.busy, (s.frontGpu ?? 0) >= Reflex.GAME_GPU].slice(-5);
    if (mainHeight === null) return null;
    const frame = s.frontBounds && fromHelper(s.frontBounds, mainHeight, this.y);
    if (s.frontVideo === true && s.front?.pid != null) {
      const rect = videoRect ? fromHelper(videoRect, mainHeight, this.y) : frame;
      if (rect) return { kind: 'video', rect };
    }
    if (frame && (s.front?.category?.endsWith('games') === true || s.fullscreen === true && this.busy.filter(Boolean).length >= 3)) return { kind: 'game', rect: frame };
    return null;
  }
}
