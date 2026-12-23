// The attention heartbeat's rules: the platform helper's `attention.sample` reading in, the bodies of agentd's `POST /context/attention` and `POST /user/coarse` and the derived scene state out.
import { finiteNumber } from '../../../../protocol/ui-bridge/values.mts';
import type { HelperAnswer } from './push-to-talk.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

export interface Rect { x: number; y: number; width: number; height: number }

export interface AttentionWindow {
  app: string | null;
  bundleId: string | null;
  pid: number | null;
  windowId: number | null;
  title: string | null;
  urlHost: string | null;
  /** `LSApplicationCategoryType` of the owning app. */
  category?: string | null;
}

/** AX role and subrole of the window that holds the focused element. */
interface FocusWindow { role: string | null; subrole: string | null }

interface InputCounters { keys: number; leftClicks: number; rightClicks: number; scrolls: number; moves: number }
interface InputIdles { key: number; pointer: number; scroll: number; click: number }
/** Only counts and idle seconds; never a key code. */
interface InputSnapshot {
  idles: InputIdles;
  keys10s: number;
  keys60s: number;
  clicks10s: number;
  scrolls30s: number;
  moves10s: number;
  switches60s: number;
  /** Left clicks near her but not on her; null leaves the field out. */
  nearClicks10s: number | null;
}

export type PresenceEdge = 'lock' | 'unlock' | 'sleep' | 'wake';

/** The helper's `screen_mode`: exclusive and presentation only Windows reads. */
type ScreenMode = 'windowed' | 'fullscreen' | 'exclusive' | 'presentation';
const SCREEN_MODES: readonly string[] = ['windowed', 'fullscreen', 'exclusive', 'presentation'] satisfies ScreenMode[];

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
  userSpeaking: boolean | null;
  focusWindow: FocusWindow | null;
  input: InputSnapshot | null;
  frontAudioOut: boolean | null;
  frontVideo: boolean | null;
  frontGpu: number | null;
  screenCaptured: boolean | null;
  /** null: the helper did not read it. */
  screenMode: ScreenMode | null;
  /** Set only on the beat sent for a presence edge. */
  edge: PresenceEdge | null;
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

/** A browser, or a Windows packaged app: its app_id is an AUMID (`PackageFamilyName!AppId`), which no executable name or
 *  bundle id here has, and it may be a browser missing here. Its windows are not known to be non-private unless the browser says so. */
export function mayBePrivate(bundleId: string | null | undefined): boolean {
  return isBrowser(bundleId) || (bundleId != null && bundleId.includes('!'));
}

/** The AX title of the focused window when it has one, else the CG window name. */
function chooseTitle(ax: string | null, cg: string | null): string | null {
  return ax !== null && ax !== '' ? ax : cg;
}

// ---- Blacklist

/** `<agentd_state_dir>/blacklist.json` v1, matched as agentd's blacklist.py does. */
export interface BlacklistRules {
  /** `allow` reads only the allow lists' windows, `deny` all; the blacklist's entries hide a window in both. */
  mode: 'allow' | 'deny';
  /** Always true in allow mode. */
  incognito: boolean;
  bundles: ReadonlySet<string>;
  /** Folded app names. */
  names: ReadonlySet<string>;
  /** Folded domains. */
  domains: readonly string[];
  titles: readonly RegExp[];
  allowBundles: ReadonlySet<string>;
  /** Folded app names. */
  allowNames: ReadonlySet<string>;
  /** Folded domains. */
  allowDomains: readonly string[];
}

/** No file: the empty allow list, which reads nothing. */
export const EMPTY_BLACKLIST: BlacklistRules = { mode: 'allow', incognito: true, bundles: new Set(), names: new Set(), domains: [],
  titles: [], allowBundles: new Set(), allowNames: new Set(), allowDomains: [] };

/** The Companion's own bundle, hidden whatever the blacklist file says. */
const OWN_BUNDLES: readonly string[] = ['local.agenticcomplex.companion'];

/** Python's str.casefold, as blacklist.py folds: equal exactly when the casefolded strings are (ß and ẞ fold as ss, ı
 *  stays apart from i). */
const fold = (s: string) => Array.from(s, (c) => (c === 'ı' ? c : c.toLowerCase().toUpperCase().toLowerCase())).join('');

const strings = (v: unknown): string[] => (Array.isArray(v) && v.every((s) => typeof s === 'string') ? v : []);

// agentd's blacklist.py compiles title rules with Python's re on str patterns; its classes, by Unicode category:
// \w a letter, a number of any kind or `_`, \d a decimal digit, \s what str.isspace() holds (JavaScript's \s lacks
// \x1c-\x1f and \x85 and holds \ufeff).
const PY_WORD = String.raw`\p{L}\p{N}_`;
const PY_SPACE = String.raw`\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const PY_CODES: Record<string, number> = { a: 7, f: 12, n: 10, r: 13, t: 9, v: 11 };
/** Each class escape inside a class and outside one. */
const PY_SETS: Record<string, [string, string]> = {
  d: [String.raw`\p{Nd}`, String.raw`\p{Nd}`], D: [String.raw`\P{Nd}`, String.raw`\P{Nd}`],
  w: [PY_WORD, `[${PY_WORD}]`], W: [`[^${PY_WORD}]`, `[^${PY_WORD}]`],
  s: [PY_SPACE, `[${PY_SPACE}]`], S: [`[^${PY_SPACE}]`, `[^${PY_SPACE}]`],
};
// Python's anchors, each of which JavaScript cannot repeat either; `^` and `$` without the `m` flag hold only at the
// text's ends. Python's \B fails on empty text.
const PY_ANCHORS: Record<string, string> = {
  A: '^', Z: '$',
  b: `(?=(?<=[${PY_WORD}])(?![${PY_WORD}])|(?<![${PY_WORD}])(?=[${PY_WORD}]))`,
  B: `(?!(?<![^])(?![^]))(?=(?<=[${PY_WORD}])(?=[${PY_WORD}])|(?<![${PY_WORD}])(?![${PY_WORD}]))`,
};

/** A title rule the shell does not read as Python does. */
class Unread extends Error {}
/** Python's re cannot hold a repeat count from this on. Its parser recurses twice a group, so under its recursion limit of
 *  1000, less the frames below it, a group nested a few hundred deep fails to compile; past this the shell reads none. */
const PY_MAXREPEAT = 4294967295, PY_NESTING = 100;

/** One character of a `v` pattern, in a class or out of one. */
const char = (code: number) => {
  const c = String.fromCodePoint(code);
  return /^[\p{L}\p{N}]$/u.test(c) ? c : `\\u{${code.toString(16)}}`;
};

/** Python's re pattern `p` as a JavaScript pattern for the `v` flag that matches the same text. Throws Unread for what
 *  it does not translate: flags (`(?i)`, `(?i:…)`), lookbehinds, conditionals, atomic groups, `\N{…}`, octal escapes,
 *  backreferences, numbered or named (JavaScript empties a group on each repeat and matches one that took no part as
 *  empty text; Python does neither), a group name beyond ASCII letters, digits and `_`, and what Python cannot compile. */
export function fromPython(p: string): string {
  const cs = Array.from(p);
  let i = 0;
  const escape = (inClass: boolean): { code: number } | { set: string } | { anchor: string } => {
    const c = cs[i++];
    if (c === undefined) throw new Unread('a trailing backslash');
    if (c in PY_CODES) return { code: PY_CODES[c] };
    if (inClass && c === 'b') return { code: 8 };
    if (c in PY_SETS) return { set: PY_SETS[c][inClass ? 0 : 1] };
    if (!inClass && c in PY_ANCHORS) return { anchor: PY_ANCHORS[c] };
    const digits = ({ x: 2, u: 4, U: 8 } as Record<string, number>)[c];
    if (digits !== undefined) {
      const hex = cs.slice(i, i + digits).join('');
      if (!new RegExp(`^[0-9A-Fa-f]{${digits}}$`).test(hex) || parseInt(hex, 16) > 0x10ffff) throw new Unread(`a bad \\${c} escape`);
      i += digits;
      return { code: parseInt(hex, 16) };
    }
    if (/^[A-Za-z0-9]$/.test(c)) throw new Unread(`the escape \\${c}`);
    return { code: c.codePointAt(0)! };
  };
  const klass = (): string => {
    let out = '[';
    if (cs[i] === '^') { out += '^'; i++; }
    for (let first = true; ; first = false) {
      const c = cs[i++];
      if (c === undefined) throw new Unread('an unclosed [');
      if (c === ']' && !first) return `${out}]`;
      const a = c === '\\' ? escape(true) : { code: c.codePointAt(0)! };
      if (cs[i] !== '-') {
        out += 'code' in a ? char(a.code) : (a as { set: string }).set;
        continue;
      }
      i++;
      const d = cs[i++];
      if (d === undefined) throw new Unread('an unclosed [');
      if (d === ']') return `${out}${'code' in a ? char(a.code) : (a as { set: string }).set}\\u{2d}]`;
      const b = d === '\\' ? escape(true) : { code: d.codePointAt(0)! };
      if (!('code' in a) || !('code' in b) || b.code < a.code) throw new Unread('a bad character range');
      out += `${char(a.code)}-${char(b.code)}`;
    }
  };
  /** Python's repeat `{m}`, `{m,}`, `{,n}`, `{m,n}` or `{,}` at the `{` at `at`, its counts however long; else null. */
  const repeat = (at: number): RegExpExecArray | null => {
    let end = at + 1;
    while (end < cs.length && /^[0-9,]$/.test(cs[end]!)) end++;
    return /^(\d*)(,(\d*))?\}$/.exec(cs.slice(at + 1, end + 1).join(''));
  };
  const open: (string | null)[] = [], named = new Set<string>();
  let out = '';
  while (i < cs.length) {
    if (open.length > PY_NESTING) throw new Unread('groups nested deeper than Python may read');
    const c = cs[i++];
    if (c === '\\') {
      const e = escape(false);
      out += 'code' in e ? char(e.code) : 'set' in e ? e.set : e.anchor;
    } else if (c === '[') {
      out += klass();
    } else if (c === '(' && cs[i] !== '?') {
      open.push(null);
      out += '(';
    } else if (c === '(') {
      const kind = cs[i + 1] ?? '';
      if (':=!'.includes(kind) && kind !== '') {
        open.push(null);
        out += `(?${kind}`;
        i += 2;
      } else if (kind === '#') {
        // Python reads an escaped `)` as part of the comment.
        let end = i + 2;
        while (end < cs.length && cs[end] !== ')') end += cs[end] === '\\' ? 2 : 1;
        if (end >= cs.length) throw new Unread('an unclosed comment');
        i = end + 1;
        // Python applies it to what stands before the comment, where JavaScript would read `x{2}(?#…)?` as lazy.
        if ('*+?'.includes(cs[i] ?? '-') || (cs[i] === '{' && repeat(i) !== null && cs[i + 1] !== '}')) {
          throw new Unread('a repeat right after a comment');
        }
      } else if (kind === 'P' && (cs[i + 2] === '<' || cs[i + 2] === '=')) {
        const end = cs.indexOf(cs[i + 2] === '<' ? '>' : ')', i + 3), name = cs.slice(i + 3, end).join('');
        if (end < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Unread('a group name');
        if (cs[i + 2] === '=') throw new Unread('a backreference');
        if (named.has(name)) throw new Unread('a group name given twice');
        named.add(name);
        open.push(name);
        out += `(?<${name}>`;
        i = end + 1;
      } else {
        throw new Unread(`the group (?${kind}`);
      }
    } else if (c === ')') {
      if (open.pop() === undefined) throw new Unread('an unbalanced )');
      out += ')';
    } else if (c === '{') {
      // Python's repeat: `{m}`, `{m,}`, `{,n}`, `{m,n}`, `{,}`; any other `{` is the character.
      const m = repeat(i - 1);
      if (m === null || m[0] === '}') out += char(0x7b);
      else if (Number(m[1] || 0) >= PY_MAXREPEAT || Number(m[3] || 0) >= PY_MAXREPEAT) throw new Unread('a repeat count Python cannot hold');
      else {
        out += `{${m[1] || '0'}${m[2] !== undefined ? `,${m[3]}` : ''}}`;
        i += m[0].length;
      }
    } else if ('|*+?^'.includes(c)) {
      out += c;
    } else if (c === '.') {
      out += String.raw`[^\n]`;
    } else if (c === '$') {
      out += String.raw`(?=\n?$)`;
    } else {
      out += char(c.codePointAt(0)!);
    }
  }
  if (open.length > 0) throw new Unread('an unclosed (');
  // Python starts a search only between characters, V8 also inside a surrogate pair, where a lookbehind sees nothing.
  return String.raw`(?:^|(?<=[^]))(?:${out})`;
}

/** A blacklist title rule as a RegExp that reads titles as agentd's Python re does, and why the shell cannot when it
 *  cannot: then it matches every title, the empty one too, so it hides every window, with a title or without, since
 *  Python may match the empty text a window without a title is judged by. */
export function titlePattern(p: string): { regex: RegExp; unread: string | null } {
  try {
    return { regex: new RegExp(fromPython(p), 'v'), unread: null };
  } catch (error) {
    return { regex: /(?:)/, unread: error instanceof Unread ? error.message : `JavaScript cannot compile it: ${(error as Error).message}` };
  }
}

const record = (v: unknown): Record<string, unknown> =>
  (asObject(v) ?? {});

/** `unread`: each title rule the shell cannot read, and why; it hides every window. */
export function parseBlacklist(json: unknown, unread?: (rule: string, why: string) => void): BlacklistRules {
  const o = record(json), allow = record(o.allow);
  const mode = o.mode === 'deny' ? 'deny' : 'allow';
  // A rule list that is not a list of strings, or an allow entry that is not an object, hides every window, as
  // blacklist.py's unreadable file does.
  if (o.allow !== undefined && asObject(o.allow) === null) return EMPTY_BLACKLIST;
  const lists = [o.bundle_ids, o.app_names, o.domains, o.title_patterns, allow.bundle_ids, allow.app_names, allow.domains];
  if (lists.some((v) => v !== undefined && !(Array.isArray(v) && v.every((s) => typeof s === 'string')))) return EMPTY_BLACKLIST;
  return {
    mode,
    incognito: mode === 'allow' || o.incognito === true,
    bundles: new Set(strings(o.bundle_ids)),
    names: new Set(strings(o.app_names).map(fold)),
    domains: strings(o.domains).map(fold),
    titles: strings(o.title_patterns).map((rule) => {
      const { regex, unread: why } = titlePattern(rule);
      if (why !== null) unread?.(rule, why);
      return regex;
    }),
    allowBundles: new Set(strings(allow.bundle_ids)),
    allowNames: new Set(strings(allow.app_names).map(fold)),
    allowDomains: strings(allow.domains).map(fold),
  };
}

/** `host` folded: it is one of `domains` or a subdomain of one. */
const under = (host: string, domains: readonly string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`));

/** A window of this shell (`ownPids`) or of the Companion bundle. */
function own(w: AttentionWindow, ownPids: readonly number[]): boolean {
  return (w.pid !== null && ownPids.includes(w.pid)) || OWN_BUNDLES.includes(w.bundleId ?? '');
}

/** `ownPids`: this shell's processes, which are hidden before any rule. A deny entry hides a window in both modes; then
 *  allow mode reads a window with a URL host by its host alone, any other by its bundle id or app name. */
export function hides(rules: BlacklistRules, w: AttentionWindow, ownPids: readonly number[]): boolean {
  if (own(w, ownPids)) return true;
  if (w.bundleId !== null && rules.bundles.has(w.bundleId)) return true;
  if (w.app !== null && rules.names.has(fold(w.app))) return true;
  // Folded and without its root dot, as blacklist.py's normal_host.
  const host = w.urlHost !== null && w.urlHost !== '' ? fold(w.urlHost).replace(/\.$/, '') : null;
  if (host !== null && under(host, rules.domains)) return true;
  const title = w.title ?? '';
  if (rules.titles.some((r) => r.test(title))) return true;
  if (rules.mode === 'deny') return false;
  if (host !== null) return !under(host, rules.allowDomains);
  return !((w.bundleId !== null && rules.allowBundles.has(w.bundleId))
    || (w.app !== null && w.app !== '' && rules.allowNames.has(fold(w.app))));
}

// ---- Redaction

// agentd's key pattern (brain/egress.py _KEY) written for JavaScript: no conditionals, and a possessive run as a lookahead
// and its backreference.
// A secret, private, access or API key name may carry more parts: `SECRET_KEY`, `api_key_v2`, `secretKey`.
// A part is an uppercase run then a lowercase one, so a long name splits only one way. A part that is itself a whole
// secret word ends the name there: the match starts again at that word, and a run of them is not rescanned from each.
const SECRET_WORD = 'client[_-]?secret|secret|private[_-]?key|access[_-]?key|api[_-]?key';
const NAME_PART = String.raw`(?:(?:[_-]|(?-i:(?<=[a-z0-9])(?=[A-Z])))(?!(?:${SECRET_WORD})(?-i:(?![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z])))(?-i:[A-Z]+[a-z0-9]*|[a-z0-9]+))`;
const SECRET_NAME = String.raw`(?i:(?:${SECRET_WORD})(?=(?<parts>${NAME_PART}*))\k<parts>|access[_-]?token|refresh[_-]?token|token|passwd|password|authorization)`;
// A name starts at a word boundary or at a camel-case hump, as in agentd: `authToken`, `appSecret`, not `mytoken`.
const NAMED = String.raw`(?:(?<![A-Za-z0-9])["']?|(?<=[a-z0-9])(?=[A-Z]))`;
// A no-break, thin or ideographic space counts as a space around the colon. After a quoted name a quoted value may stand
// on the next line, as formatted JSON puts it; after a bare one that is code, `class Token:` and its docstring.
const SPACE = String.raw`[ \t\u00a0\u2000-\u200a\u202f\u3000]`;
const SEP = String.raw`(?:["']${SPACE}*:${SPACE}*\r?\n${SPACE}*(?=["'])|["']?${SPACE}*[:=]${SPACE}*)`;
// A word written together with a secret word at its end names a secret too: `DBPASSWORD=…`, `mytoken: …`; a GitHub
// token is no name.
const GLUED = String.raw`(?<![A-Za-z0-9_])(?!gh[pousr]_|github_pat_)[A-Za-z0-9_]+(?i:password|passwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|authorization)`
  + String.raw`["']?${SPACE}*[:=]${SPACE}*`;
// A quote cut before its close, or in its final escape, runs to the end of the text.
const QUOTED = String.raw`"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)`;
// A value ends at a comma or semicolon, a full-width one too, so it does not take the number written after it; a
// full-width semicolon before ASCII that starts no new field is part of it. It may hold `<` and `>`, but one that is
// only a `<…>` closed on its line, or one before a name, is a placeholder, and a lone `>` is an arrow. One ending in a
// separator took a name, so a quoted value after it is taken too.
const VALUE = String.raw`(?:[^\s,;，；。、"'<>}]|>(?=[^\s,;，；。、"'}])|<(?![^<>\r\n]*>(?:(?![^\s,;，；。、"'}])|`
  + String.raw`[A-Za-z0-9_-]*(?i:password|passwd|secret|token|key|authorization)["']?${SPACE}*[:=])))`
  + String.raw`(?:[^\s,;，；。、"'}]|；(?![A-Za-z0-9_-]+[:=])(?=[\x21-\x7e])(?![,;"'}]))*(?:(?<=[:=：＝])${SPACE}*(?:${QUOTED}))?`;
// A scheme word's credential may stand after any spaces and line breaks.
const GAP = String.raw`(?:${SPACE}|[\r\n\u2028\u2029])+`;
const NO_SCHEME = String.raw`(?!(?i:bearer|basic)${GAP}[^\s,;"'<>])(?!\[已遮蔽:密钥\])`;
const KEY = new RegExp(
  // Any Authorization scheme but Bearer and Basic (`Token`, `Digest`, `Negotiate`) is masked with its credential to the
  // end of the line, a credential folded onto the next line too; a quote opened there at a word's start or after `=` or
  // `:` is taken to its close, on a later line too.
  String.raw`(?<authz>(?:${NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization)${SEP})${NO_SCHEME}(?:[A-Za-z]+[ \t]*\r?\n[ \t]+)?${VALUE}`
  + String.raw`(?:[ \t]+(?:${QUOTED}|[^ \t\r\n"'])(?:(?<=[=:])(?:${QUOTED})|[^ \t\r\n])*)*[ \t]*|`
  // A named value: `password=…`, `api_key: …`, `"token": "…"`; after a scheme word only the credential is masked.
  + String.raw`(?<named>${NAMED}${SECRET_NAME}${SEP}|${GLUED})`
  + String.raw`(?:(?<quote>["'])(?<quoted>(?:\\[\s\S]|(?!\k<quote>)[^\\])*)(?:(?<close>\k<quote>)|\\?$)|`
  + String.raw`(?<scheme>(?i:bearer|basic)${GAP})(?<credential>[^\s,;"'<>]+)|${NO_SCHEME}${VALUE})|`
  // Elsewhere a scheme word counts only before a credential-shaped value, so prose keeps it.
  // The credential is a whole word; a closing bracket or text in another script may follow it, and a full stop or a
  // hyphen, which base64 does not hold, a Basic one.
  + String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))(?:(?<basic>(?i:basic)${GAP})(?<b64>[A-Za-z0-9+/]{4,}={0,2})(?![^\s,;"'<>)\]}.\-\u{80}-\u{10FFFF}])|`
  + String.raw`(?<bearer>(?i:bearer)${GAP})(?=[A-Za-z0-9._~+/_-]*?(?:[0-9]|[._~+/_-][A-Za-z0-9]))[A-Za-z0-9._~+/_-]+=*`
  + String.raw`(?![^\s,;"'<>)\]}\u{80}-\u{10FFFF}]))|`
  + String.raw`(?<![A-Za-z0-9_])(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+|`
  + String.raw`AKIA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abprs]-[A-Za-z0-9-]+|AGE-SECRET-KEY-1[0-9A-Z]+|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)`,
  'gu');
const KEY_MARKERS = ['key', 'token', 'passwd', 'password', 'secret', 'authorization', 'bearer', 'basic', 'sk-', 'gh', 'github_pat_', 'akia', 'xox',
  'eyj', 'age-secret-key-1'];
const UUID = '[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}';
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];

/** Basic credentials are base64 of `user:password`; a word like `arithmetic` only looks like base64. */
function basicCredential(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0))).includes(':');
  } catch {
    return false;
  }
}

type KeyGroups = Partial<Record<'authz' | 'named' | 'quote' | 'quoted' | 'close' | 'scheme' | 'credential' | 'basic' | 'b64' | 'bearer', string>>;

function key(match: string, ...rest: unknown[]): string {
  const g = rest[rest.length - 1] as KeyGroups;
  if (g.quote !== undefined) {
    return g.quoted === '[已遮蔽:密钥]' ? match : `${g.named}${g.quote}[已遮蔽:密钥]${g.close ?? ''}`;
  }
  if (g.credential === '[已遮蔽:密钥]') return match;
  if (g.b64 !== undefined && !basicCredential(g.b64)) return g.basic + g.b64.replace(KEY, key);
  return `${g.authz ?? (g.named ?? '') + (g.scheme ?? '')}${g.basic ?? g.bearer ?? ''}[已遮蔽:密钥]`;
}

function luhn(digits: string): boolean {
  const total = [...digits].reverse().reduce((sum, d, i) => {
    const value = Number(d) * (i % 2 ? 2 : 1);
    return sum + (value > 9 ? value - 9 : value);
  }, 0);
  return total % 10 === 0;
}

/** GB 11643: the 18th character is the weighted sum of the first 17 digits mod 11, mapped through 10X98765432. */
function idCheck(value: string): boolean {
  return '10X98765432'[ID_WEIGHTS.reduce((sum, w, i) => sum + Number(value[i]) * w, 0) % 11] === value[17]!.toUpperCase();
}

/** Phone, card and ID numbers are found with full-width digits, signs, brackets and spaces read as ASCII, one for one. */
const halfWidth = (text: string): string => text.replace(/[\uff08\uff09\uff0b\uff0d\uff10-\uff19\u3000]/gu,
  (c) => (c === '\u3000' ? ' ' : String.fromCharCode(c.charCodeAt(0) - 0xfee0)));

// Written whole or as 6-8-4 with one kind of separator, its X full-width too; its check digit lets it stand right after
// a letter or `_`.
const ID_CARD = /(?<![0-9])[1-9][0-9]{5}([ -]?)[0-9]{8}\1[0-9]{3}[0-9XxＸｘ](?![0-9A-Za-z_])/gu;

function idCards(text: string): string {
  let out = '', pos = 0;
  for (const m of halfWidth(text).matchAll(ID_CARD)) {
    if (!idCheck(m[0].replace(/[ -]/gu, '').replace(/[Ｘｘ]/u, 'X'))) continue;
    out += `${text.slice(pos, m.index)}[已遮蔽:身份证]`;
    pos = m.index + m[0].length;
  }
  return out + text.slice(pos);
}

// Digit groups joined by single spaces or hyphens; a card number is a stretch of whole groups in one.
const DIGIT_RUN = new RegExp(String.raw`(${UUID})|[0-9]+(?:[ -]+[0-9]+)*`, 'gu');

/** Group sizes as card numbers are written: whole, fours with a shorter last group, or 4-6-4 and 4-6-5. */
function cardLayout(sizes: number[]): boolean {
  return sizes.length === 1 || (sizes.slice(0, -1).every((n) => n === 4) && sizes[sizes.length - 1]! <= 4)
    || ['4,6,4', '4,6,5'].includes(sizes.join(','));
}

/** Card numbers start with 2-6, so millisecond timestamps (1…) and mobiles with 86 do not reach the Luhn check.
 *  `phones` marks the characters of the phone numbers masked with the cards. */
function cardSpans(text: string, phones: Uint8Array): [number, number][] {
  const spans: [number, number][] = [];
  for (const run of text.matchAll(DIGIT_RUN)) {
    if (run[1] !== undefined) continue;
    const groups = [...run[0].matchAll(/[0-9]+/gu)].map((g) => [run.index + g.index, run.index + g.index + g[0].length] as const);
    const sizes = groups.map(([start, end]) => end - start);
    const runEnd = run.index + run[0].length;
    const last = groups.length - 1;
    // No card starts right after a digit or `+`, or ends right before a letter or `_`; its Luhn digit lets it start right
    // after a letter, `_` or `-`.
    const opens = !/[0-9+]/u.test(text.slice(run.index - 1, run.index) || ' ');
    const closes = !/[A-Za-z_]/u.test(text.slice(runEnd, runEnd + 1) || ' ');
    const card = (i: number, j: number, starts: boolean, ends: boolean): boolean => {
      const length = sizes.slice(i, j + 1).reduce((sum, n) => sum + n, 0);
      if (!(starts && ends && length >= 13 && length <= 19 && '23456'.includes(text[groups[i]![0]]!))) return false;
      return luhn(text.slice(groups[i]![0], groups[j]![1]).replace(/[ -]/gu, ''));
    };
    // Every stretch laid out as a card, so digits written before or after one cannot hide it; and the whole run.
    const found: [number, number][] = [];
    for (let i = 0; i <= last; i++) {
      for (let j = i; j <= Math.min(i + 4, last); j++) {
        if (cardLayout(sizes.slice(i, j + 1)) && card(i, j, i > 0 || opens, j < last || closes)) found.push([i, j]);
      }
    }
    if (card(0, last, opens, closes)) found.push([0, last]);
    // What is left between masked numbers is a run of its own once they are masked, so it is taken whole too.
    const covered = groups.map(([start]) => phones[start] === 1);
    for (const [i, j] of found) covered.fill(true, i, j + 1);
    for (let k = 0; k <= last;) {
      if (covered[k]) {
        k++;
        continue;
      }
      let end = k;
      while (end < last && !covered[end + 1]) end++;
      if ((k !== 0 || end !== last) && card(k, end, k === 0 ? opens : text[groups[k]![0] - 1] === ' ', end === last ? closes : true)) {
        found.push([k, end]);
      }
      k = end + 1;
    }
    spans.push(...found.map(([i, j]) => [groups[i]![0], groups[j]![1]] as [number, number]));
  }
  return spans;
}

// International and Chinese mobile numbers are found apart, so neither takes the first digits of the other. Anything
// may come right before `+`: a digit ends the number before, as when two phones are written together, and a letter may
// be a word written right before it or the `n` of an escaped line break. Dots count only after the country code and
// area group and with no space after them, so `+1.25 -0.5` stays; digits after a dot that follows a number are taken
// with it. Possessive runs of agentd's pattern are written as a lookahead and its backreference.
const PHONES = [
  String.raw`(?:\+[0-9](?:(?:(?=(?<s1>[ -]*))\k<s1>\(?|\)(?=(?<s2>[ -]*))\k<s2>)[0-9]){7,14}(?:\.[0-9]+)*|`
    + String.raw`(?<dotted>\+[0-9]{1,3}(?:(?=(?<s3>[ -]*))\k<s3>\((?=(?<d1>[0-9]+))\k<d1>\)(?=(?<s4>[ -]*))\k<s4>|(?=(?<s5>[ -]+))\k<s5>|\.)`
    + String.raw`(?=(?<d2>[0-9]+))\k<d2>(?=(?<d3>(?:\.[0-9]+)+))\k<d3>))`,
  String.raw`(?:(?<![0-9A-Za-z_+])|(?<=\\[nrt]))(?:86[ -]*)?1[3-9](?:[ ()-]*[0-9]){9}`,
].map((number) => new RegExp(String.raw`(?<uuid>${UUID})|(?<hex32>(?<![0-9A-Za-z_])[0-9A-Fa-f]{32}(?![0-9A-Za-z_]))|`
  + String.raw`(?:${number})(?:(?:x|ext)[0-9]+)?(?![0-9A-Za-z_])`, 'gu'));

/** Where each line of a unified diff's hunk starts: the lines after an `@@ -` line that open with a sign or a space. */
function hunkLines(text: string): Set<number> {
  const starts = new Set<number>();
  if (!text.includes('@@ -')) return starts;
  let inside = false, pos = 0;
  for (const line of text.split('\n')) {
    if (/^@@ -[0-9]/u.test(line)) inside = true;
    else if (inside && /^[ +\\-]/u.test(line)) starts.add(pos);
    else inside = false;
    pos += line.length + 1;
  }
  return starts;
}

/** Where a URL's query runs: from a word's first `?` to the word's end, when an `=` follows the `?`. */
function querySpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  if (text.includes('?')) for (const w of text.matchAll(/\S+/gu)) {
    const q = w[0].indexOf('?');
    if (q >= 0 && w[0].includes('=', q)) spans.push([w.index + q, w.index + w[0].length]);
  }
  return spans;
}

function phone(match: RegExpExecArray, hunk: Set<number>, queries: [number, number][]): boolean {
  const g = match.groups!;
  if (g.uuid !== undefined || g.hex32 !== undefined) return false;
  if (g.dotted !== undefined) {
    const digits = g.dotted.replace(/[^0-9]/gu, '').length;
    if (digits < 8 || digits > 15) return false;
  }
  // In a URL's query a `+` right after a letter is a space: `q=shoes+592442350`.
  if (match[0][0] === '+' && /[A-Za-z]/u.test(match.input[match.index - 1] ?? '')) {
    let lo = 0, hi = queries.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (queries[mid]![0] <= match.index) lo = mid + 1; else hi = mid; }
    if (lo > 0 && match.index < queries[lo - 1]![1]) return false;
  }
  // In a unified diff's hunk a line of only `+digits` is an added line, not a phone number, unless it is a Chinese mobile.
  const next = match.input[match.index + match[0].length];
  return !(hunk.has(match.index) && /^\+[0-9]+$/u.test(match[0]) && !/^\+(?:86)?1[3-9][0-9]{9}$/u.test(match[0])
    && (next === undefined || next === '\n' || next === '\r'));
}

/** Both are found in the same text and masked together, so a phone cannot take the first digits of a card written
 *  after it, nor a card stretch the middle of a phone; a masked stretch holding a card is a card. */
function cardsAndPhones(text: string): string {
  const hunk = hunkLines(text), queries = querySpans(text), folded = halfWidth(text);
  const phones = PHONES.flatMap((pattern) => [...folded.matchAll(pattern)]).filter((m) => phone(m, hunk, queries)).map((m) => [m.index, m.index + m[0].length] as const);
  const marked = new Uint8Array(text.length);
  for (const [start, end] of phones) marked.fill(1, start, end);
  const marks: [number, number, boolean][] = [...cardSpans(folded, marked).map(([s, e]) => [s, e, true] as [number, number, boolean]),
    ...phones.map(([s, e]) => [s, e, false] as [number, number, boolean])];
  marks.sort((a, b) => a[0] - b[0] || a[1] - b[1] || Number(a[2]) - Number(b[2]));
  const merged: [number, number, boolean][] = [];
  for (const [start, end, card] of marks) {
    const top = merged[merged.length - 1];
    if (top !== undefined && start < top[1]) merged[merged.length - 1] = [top[0], Math.max(top[1], end), top[2] || card];
    else merged.push([start, end, card]);
  }
  let out = '';
  let pos = 0;
  for (const [start, end, card] of merged) {
    out += text.slice(pos, start) + (card ? '[已遮蔽:银行卡]' : '[已遮蔽:电话]');
    pos = end;
  }
  return out + text.slice(pos);
}

const DIGITS = [...'0123456789０１２３４５６７８９'];

// A local part starts at a boundary, so a long token is not tried from every character; it holds at most 64
// characters, and a quote ends it, so a quoted address keeps its quotes. An address written right after another is
// taken with it.
const EMAIL = /(?<![A-Za-z0-9._%+-])(?:(?=[A-Za-z0-9._%+-]{1,64}@)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63})+/gu;
// Masked too: a local part of any character an address may hold, a quote among them right after a letter or digit
// (`o'connor@`), and a domain whose last label starts with a letter (`example.xn--p1ai`), whose first label holds one
// (`host.8`) or that is an IPv4 address (`deploy@10.0.0.12`), so a version (`react@18.2.0`, `pkg@1.0.0-rc.1`) stays.
const ATEXT = '[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]';
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const EMAIL_WIDE = new RegExp(String.raw`(?<!${ATEXT})${ATEXT}+(?:(?<=[A-Za-z0-9])'${ATEXT}*)?@`
  + String.raw`(?:(?:${LABEL}\.)+(?=[A-Za-z])${LABEL}|(?=[A-Za-z0-9-]*[A-Za-z])(?:${LABEL}\.)+${LABEL}|`
  + String.raw`[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?![0-9A-Za-z-]|\.[0-9]))`, 'gu');

/** What either address pattern takes is masked, overlapping stretches as one address. */
function emails(text: string): string {
  const spans = [EMAIL, EMAIL_WIDE].flatMap((pattern) => [...text.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]));
  spans.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
  const merged: number[][] = [];
  for (const [start, end] of spans) {
    const top = merged[merged.length - 1];
    if (top !== undefined && start! < top[1]!) top[1] = Math.max(top[1]!, end!);
    else merged.push([start!, end!]);
  }
  let out = '', pos = 0;
  for (const [start, end] of merged) {
    out += `${text.slice(pos, start)}[已遮蔽:邮箱]`;
    pos = end!;
  }
  return out + text.slice(pos);
}

/** A private key block; one cut before its END line runs to the end of the text. */
export const PRIVATE_KEY = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY((?: BLOCK)?)-----[\s\S]*?(?:-----END \1PRIVATE KEY\2-----|$)/gu;
/** A PuTTY key file, to its Private-MAC line; one cut before it runs to the end of the text. */
export const PUTTY_KEY = /PuTTY-User-Key-File-[0-9]+:[\s\S]*?(?:Private-MAC:[ \t]*[0-9A-Fa-f]*|$)/gu;

const REDACTIONS: { markers: string[]; expression: RegExp; replacement: string | ((...args: never[]) => string) }[] = [
  { markers: ['-----begin '], expression: PRIVATE_KEY, replacement: '[已遮蔽:私钥]' },
  { markers: ['putty-user-key-file-'], expression: PUTTY_KEY, replacement: '[已遮蔽:私钥]' },
  { markers: KEY_MARKERS, expression: KEY, replacement: key },
  // The whole text, for the addresses either e-mail pattern takes.
  { markers: ['@'], expression: /[\s\S]+/u, replacement: emails },
  // Before the phone rule, which would take a run of 11 digits inside a longer number; the whole text, for the ID numbers.
  { markers: DIGITS, expression: /[\s\S]+/u, replacement: idCards },
  { markers: DIGITS, expression: /(?:(?<![0-9A-Za-z_-])|(?<=\\[nrt]))(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9A-Za-z_-])/gu,
    replacement: '[已遮蔽:社会安全号]' },
];

/** A rule runs only when its literal marker is in the text. Only `+` numbers and Chinese mobiles are phones; a UUID or
 *  32-digit hex keeps its digits. */
export function redactFirstPass(text: string): string {
  const lower = text.toLowerCase();
  const masked = REDACTIONS.reduce((value, { markers, expression, replacement }) => {
    if (!markers.some((m) => lower.includes(m))) return value;
    return value.replace(expression, replacement as never);
  }, text);
  return DIGITS.some((d) => masked.includes(d)) ? cardsAndPhones(masked) : masked;
}

// The second pass, rule for rule agentd's (brain/egress.py _second_pass), masks only what the first left in view: each
// rule names spans of the first pass's output, and only the text between markers inside them becomes a key marker, so
// every character the first pass hid stays hidden.
const MARK = /\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]/gu;
// The value after a secret name in KEY, word for word.
const NAMED_VALUE = String.raw`(?:(?<quote>["'])(?<quoted>(?:\\[\s\S]|(?!\k<quote>)[^\\])*)(?:(?<close>\k<quote>)|\\?$)|`
  + String.raw`(?<scheme>(?i:bearer|basic)${GAP})(?<credential>[^\s,;"'<>]+)|${NO_SCHEME}${VALUE})`;
// `=` or `:`, a full-width one too, and a value right after a key marker: the first pass took the name into the value
// before it, as in `password=abcTOKEN = 'x'`. After a bare value masked so, the next `= value` follows a marker too.
const MARK_VALUE = String.raw`(?<sep>${SPACE}*[:=：＝]${SPACE}*)${NAMED_VALUE}`;
// A secret name before a full-width `=` or `:`, which the first pass's separator lacks: `TOKEN：value`.
const FULL_WIDTH = String.raw`(?<named>${NAMED}${SECRET_NAME}["']?${SPACE}*[：＝]${SPACE}*)${NAMED_VALUE}`;
// What a named value runs on with after the full-width comma, semicolon or stop the first pass ended it at, to the next
// space or Chinese, Japanese or Korean letter, which starts the prose after it: a password may hold one, and the first
// pass reads a field or number after it on its own.
const AFTER_NAMED = String.raw`(?:${NAMED}${SECRET_NAME}${SEP}|${GLUED})\[已遮蔽:密钥\][，；。、]`
  + String.raw`(?<run>(?:\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]|(?!\[已遮蔽:)[^\s,;"'}\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af])+)`;
// A pattern as agentd's Python re reads it: its \s lacks \ufeff and holds \x1c-\x1f and \x85, and under (?i:) it takes
// İ and ı for i, which JavaScript does not. The first pass's words with an i are spelled out.
const asPython = (source: string) => source.replaceAll(String.raw`\s`, PY_SPACE)
  .replace(/(?<![<\w])(?:client|private|api|authorization|basic)(?![>\w])/g, (word) => word.replaceAll('i', '[iİı]'));
/** The characters JavaScript and agentd's Python read apart in the rules above; ſ, which JavaScript's (?i:) takes for s,
 *  is missing from a lower-cased text's words. */
const READ_APART = /[\ufeff\x1c-\x1f\x85İıſ]/u;
const pyLower = (text: string) => text.replace(/[İı]/gu, 'i').replaceAll('ſ', 's').toLowerCase();
const KEY_PY = new RegExp(asPython(KEY.source), 'gud');

/** agentd's first pass as its Python re reads the text. */
function pythonFirstPass(text: string): string {
  const folded = pyLower(text);
  const masked = REDACTIONS.reduce((value, { markers, expression, replacement }) => {
    if (!markers.some((m) => folded.includes(m))) return value;
    return value.replace(expression === KEY ? KEY_PY : expression, replacement as never);
  }, text);
  return DIGITS.some((d) => masked.includes(d)) ? cardsAndPhones(masked) : masked;
}

// A prefixed key the first pass did not see because a letter, digit or `_` stands right before it, each in its own full
// shape: a run of its characters long enough and holding a capital, a small letter and a digit (an AWS id a digit, a
// Slack token a digit and a letter), so `risk-assessment2024` and `sk-folding-cube` stay. A run is taken whole, so one
// holding the prefix again is read once. Google, GitLab, Hugging Face and npm keys are found only here; they may hold no
// digit.
const PREFIXED: [RegExp, number, RegExp[]][] = ([
  [String.raw`sk-ant-([A-Za-z0-9_-]*)`, 8, '[A-Z] [a-z] [0-9]'], [String.raw`sk-([A-Za-z0-9_-]*)`, 20, '[A-Z] [a-z] [0-9]'],
  [String.raw`gh[pousr]_([A-Za-z0-9_]*)`, 36, '[A-Z] [a-z] [0-9]'], [String.raw`github_pat_([A-Za-z0-9_]*)`, 22, '[A-Z] [a-z] [0-9]'],
  [String.raw`AKIA([A-Z0-9]{16})(?![A-Z0-9])`, 16, '[0-9]'], [String.raw`xox[abprs]-([A-Za-z0-9-]*)`, 10, '[0-9] [A-Za-z]'],
  [String.raw`AGE-SECRET-KEY-1([0-9A-Z]+)`, 1, ''], [String.raw`AIza([A-Za-z0-9_-]*)`, 35, ''],
  [String.raw`glpat-([A-Za-z0-9_-]*(?:\.[0-9a-z]{2}\.[0-9a-z]{9})?)`, 20, ''], [String.raw`hf_([A-Za-z0-9]*)`, 30, '[A-Z] [a-z]'],
  [String.raw`npm_([A-Za-z0-9]*)`, 30, '[A-Z] [a-z]'],
] as const).map(([p, length, needs]) => [new RegExp(p, 'gu'), length, needs.split(' ').filter((c) => c).map((c) => new RegExp(c, 'u'))]);
// A JWT's payload is a JSON object too.
const JWT_HEAD = /eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/gu;
const JWT_REST = /\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/yu;
// The password in `scheme://user:password@host`; a raw one may hold `@`, so it runs to the last.
const URL_PASSWORD = /(?<=[A-Za-z0-9]):\/\/[^\x00-\x20\x7f-\u{10ffff}"'#/:<>?@]*:([^\x00-\x20\x7f-\u{10ffff}"'#/<>?]+)@/dgu;
// A Chinese password label and its value in ASCII, so `密码：请联系管理员` stays; a length like `8-16位` is no value.
// After 是 or 为 without a colon, which prose has too, the value holds six characters or more, one a digit.
const PASSWORD_CHAR = String.raw`(?:(?!\[已遮蔽:)[!#-&(-+\--:=?-\|~])`;
const PASSWORD_END = `(?!${PASSWORD_CHAR}|[位个個字])`;
const PASSWORD_QUOTED = `"([ !#-~]{4,})"|'([ -&(-~]{4,})'`;
const CHINESE_PASSWORD = new RegExp(`(?:密码|密碼|口令)["']?${SPACE}*(?:(?:(?:是|为|為)${SPACE}*)?[:：=＝]${SPACE}*`
  + `(?:${PASSWORD_QUOTED}|[“‘「『]?(${PASSWORD_CHAR}{4,})${PASSWORD_END})|`
  + `(?:是|为|為)${SPACE}*(?:${PASSWORD_QUOTED}|[“‘「『]?((?=${PASSWORD_CHAR}*[0-9])${PASSWORD_CHAR}{6,})${PASSWORD_END}))`, 'dgu');
// A label that ends its line, and the value on the next, rule for rule agentd's _NEXT_LINE: `Password:` over `hunter2`.
// A value of four characters or more holding a digit is taken after any secret name; one alone on its line, or quoted,
// only after a name that opens its line, so `Password:` over `Forgot password?` stays and `class Token:` keeps its
// docstring; a lone word ending in `:` is the next key. After Authorization a scheme and its credential are taken to the
// line's end, as on one line; after a Chinese label an ASCII value, as on one line.
const LINE_BREAK = String.raw`["']?${SPACE}*[:=：＝]${SPACE}*(?:\r?\n${SPACE}*)+`;
const LINE_NAME = String.raw`(?:(?<![A-Za-z0-9_])(?!gh[pousr]_|github_pat_)[A-Za-z0-9_]+`
  + String.raw`(?i:password|passwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|authorization))`;
const LINE_TOKEN = `[^${PY_SPACE},;"'}]`;
const NEXT_LINE = [
  `(?:密码|密碼|口令)${LINE_BREAK}(?:${PASSWORD_QUOTED}|[“‘「『]?(${PASSWORD_CHAR}{4,})${PASSWORD_END})`,
  String.raw`(?:${NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization)${LINE_BREAK}(?!(?i:bearer|basic)${GAP})`
    + String.raw`([A-Za-z][A-Za-z0-9_-]*[ \t]+[^ \t\r\n](?:[^\r\n]*[^ \t\r\n])?)`,
  String.raw`(?:${NAMED}${SECRET_NAME}|${LINE_NAME})${LINE_BREAK}(?:"((?=[^"\r\n]*[0-9])[^"\r\n]{4,})"|'((?=[^'\r\n]*[0-9])[^'\r\n]{4,})'|`
    + String.raw`((?=${LINE_TOKEN}*[0-9])${LINE_TOKEN}{4,}))`,
  String.raw`(?<![^\n])${SPACE}*(?:-${SPACE}+)?(?:[A-Za-z0-9_-]+\.)*(?:["']?${SECRET_NAME}|${LINE_NAME})${LINE_BREAK}`
    + String.raw`(?:"((?:\\[\s\S]|[^"\\])*)(?:"|\\?$)|'((?:\\[\s\S]|[^'\\])*)(?:'|\\?$)|([!#-&(-+\--|~]+)(?<!:)(?=${SPACE}*(?:\r?\n|$)))`,
];
/** The words the second pass's own rules need; a text with none of these or KEY_MARKERS, and no marker, skips it. */
const SECOND_MARKERS = [...KEY_MARKERS, 'aiza', 'glpat-', 'hf_', 'npm_', '://', '密码', '密碼', '口令'];
// Read once the rules above leave nothing more, rule for rule agentd's _LAST_AUTHORIZATION. On the line after
// Authorization: a credential of any shape behind Bearer or Basic, or behind the key marker a scheme word alone on its
// line became; else the first value there of any shape. A word ending in `:` is the next field. After a full-width `:` or
// `=` the rest of the line, as after an ASCII one.
const CREDENTIAL = String.raw`([^\s,;"'<>]*[^\s,;"'<>:])(?![^\s,;"'<>])`;
const LAST_AUTHORIZATION = [
  String.raw`(?:${NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization)${LINE_BREAK}`
    + String.raw`(?:(?:(?i:bearer|basic)${GAP}|\[已遮蔽:密钥\]${SPACE}*\r?\n${SPACE}*(?=[^\s,;"'<>]*[A-Za-z0-9]))${CREDENTIAL}|`
    + String.raw`(?!(?i:bearer|basic)(?![^\s,;"'<>]))(?=[^\s,;"'<>]*[A-Za-z0-9])${CREDENTIAL})`,
  String.raw`(?:${NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization)["']?${SPACE}*[：＝]${SPACE}*(?!(?i:bearer|basic)${GAP})`
    + String.raw`([^\s"'](?:[^\r\n]*[^ \t\r\n])?)`,
];
// Also read last, on the digits left in view: a card number in a standard grouping with one separator throughout, which
// may stand among other groups of digits; no card starts right after `+` or ends right before a letter or `_`.
// Groupings: https://baymard.com/checkout-usability/credit-card-patterns
const CARD_GROUPINGS = new Set(['4,4,4,4', '4,6,5', '4,6,4', '4,4,5', '4,4,4,4,3', '6,13']);
const CARD_SEPARATOR = /^(?:[-\t\u00a0\u202f./]| +)$/u;

function groupedCards(text: string): string {
  const folded = halfWidth(text);
  const starts: number[] = [], ends: number[] = [], separators: (string | null)[] = [];
  const group = /[0-9]+/gu;
  for (let m = group.exec(folded); m !== null; m = group.exec(folded)) {
    const between = starts.length > 0 ? folded.slice(ends[ends.length - 1], m.index) : '';
    separators.push(CARD_SEPARATOR.test(between) ? between : null);
    starts.push(m.index);
    ends.push(group.lastIndex);
  }
  const spans: [number, number][] = [];
  for (let i = 0; i < starts.length; i++) {
    const size = ends[i]! - starts[i]!;
    if (!(size === 4 || size === 6 || (size >= 13 && size <= 19)) || !'23456'.includes(folded[starts[i]!]!)
      || folded[starts[i]! - 1] === '+') continue;
    let digits = '', layout = '';
    for (let j = i; j < Math.min(i + 5, starts.length); j++) {
      if (j > i && (separators[j] === null || (j > i + 1 && separators[j] !== separators[i + 1]))) break;
      layout += (j > i ? ',' : '') + (ends[j]! - starts[j]!);
      digits += folded.slice(starts[j], ends[j]);
      // A run its separator goes on past, before or after (a TSV row, a dotted version, a path), is not a card.
      const sep = separators[i + 1] ?? '';
      // A tab, dot or slash right before or after it is enough; a space or hyphen only with a digit beyond it.
      const joins = (at: number) => /^[\t./]$/u.test(sep) || /[0-9]/u.test(folded[at] ?? '');
      if (j > i && ((folded.slice(Math.max(0, starts[i]! - sep.length), starts[i]) === sep && joins(starts[i]! - sep.length - 1))
        || (folded.startsWith(sep, ends[j]) && joins(ends[j]! + sep.length)))) continue;
      if ((CARD_GROUPINGS.has(layout) || (j === i && digits.length >= 13))
        && !/[A-Za-z_]/u.test(folded[ends[j]!] ?? ' ') && luhn(digits)) {
        spans.push([starts[i]!, ends[j]!]);
      }
    }
  }
  let out = '', pos = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (end <= pos) continue;
    out += start < pos ? '' : `${text.slice(pos, start)}[已遮蔽:银行卡]`;
    pos = end;
  }
  return out + text.slice(pos);
}

/** `text` with the text between markers in each span a key marker. */
function cover(text: string, spans: [number, number][]): string {
  let out = '', pos = 0;
  for (let [start, end] of spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    start = Math.max(start, pos);
    if (start >= end) continue;
    out += text.slice(pos, start);
    let at = start;
    for (const mark of text.slice(start, end).matchAll(MARK)) {
      if (start + mark.index > at) out += '[已遮蔽:密钥]';
      out += mark[0];
      at = start + mark.index + mark[0].length;
    }
    if (end > at) out += '[已遮蔽:密钥]';
    pos = end;
  }
  return out + text.slice(pos);
}

/** What the first pass's key rule masks of `m`: the quoted text, a scheme's credential, or what follows the first of
 *  `prefixes` that took part. */
function valueSpan(m: RegExpExecArray, prefixes: string[]): [number, number] {
  const g = m.groups!, at = m.indices!.groups!;
  if (g.quote !== undefined) return at.quoted!;
  if (g.credential !== undefined) return at.credential!;
  const prefix = prefixes.find((p) => g[p] !== undefined);
  return [prefix === undefined ? m.index : at[prefix]![1], m.index + m[0].length];
}

/** The first pass's key rule again: a marker it wrote can open a name it could not see, as in `[已遮蔽:邮箱]_TOKEN=x`. */
function keySpans(text: string, pattern: RegExp, offset = 0): [number, number][] {
  const spans: [number, number][] = [];
  for (const m of text.matchAll(pattern)) {
    const b64 = m.groups!.b64;
    if (b64 !== undefined && !basicCredential(b64)) spans.push(...keySpans(b64, pattern, offset + m.indices!.groups!.b64![0]));
    else spans.push(valueSpan(m, ['authz', 'named', 'basic', 'bearer']).map((i) => offset + i) as [number, number]);
  }
  return spans;
}

function afterKeySpans(text: string, after: RegExp, next: RegExp): [number, number][] {
  const spans: [number, number][] = [];
  after.lastIndex = 0;
  for (let m = after.exec(text); m !== null; m = after.exec(text)) {
    for (let v: RegExpExecArray | null = m; v !== null;) {
      spans.push(valueSpan(v, ['sep']));
      after.lastIndex = next.lastIndex = v.index + v[0].length;
      // A quoted value keeps its closing quote, so nothing after it follows a marker.
      v = v.groups!.quote !== undefined ? null : next.exec(text);
    }
  }
  return spans;
}

function prefixedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const [pattern, length, needs] of PREFIXED) {
    for (const m of text.matchAll(pattern)) {
      if (m[1]!.length >= length && needs.every((c) => c.test(m[1]!))) spans.push([m.index, m.index + m[0].length]);
    }
  }
  for (const head of text.matchAll(JWT_HEAD)) {
    JWT_REST.lastIndex = head.index + head[0].length;
    const rest = JWT_REST.exec(text);
    if (rest !== null) spans.push([head.index, rest.index + rest[0].length]);
  }
  return spans;
}

/** The value each pattern took: its last group that took part, as a secret name's own group stands before it. */
const passwordSpans = (text: string, nextLine: RegExp[]): [number, number][] => [URL_PASSWORD, CHINESE_PASSWORD, ...nextLine]
  .flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m.indices!.slice(1).findLast((span) => span !== undefined)!));

/** Whether `next` is `old` with stretches of one or more characters each replaced by a marker. */
function replaced(old: string, next: string): boolean {
  const chunks = next.split(MARK);
  if (chunks.length === 1) return next === old;
  if (!old.startsWith(chunks[0]!)) return false;
  let pos = chunks[0]!.length;
  for (const chunk of chunks.slice(1, -1)) {
    pos = old.indexOf(chunk, pos + 1);
    if (pos < 0) return false;
    pos += chunk.length;
  }
  return old.length - chunks[chunks.length - 1]!.length > pos && old.endsWith(chunks[chunks.length - 1]!);
}

/** The first pass again on each stretch between markers, read with the markers around it: a number or name right after
 *  a letter the second pass masked stands alone now. A stretch is taken only if markers replaced parts of it. */
function between(text: string, first: (text: string) => string): string {
  const marks = [...text.matchAll(MARK)];
  if (marks.length === 0) return text;
  let out = '', pos = 0;
  for (let i = 0; i <= marks.length; i++) {
    const before = i > 0 ? marks[i - 1]![0] : '', after = i < marks.length ? marks[i]![0] : '';
    let stretch = text.slice(pos, after ? marks[i]!.index : text.length);
    const masked = stretch ? first(before + stretch + after) : '';
    const inner = masked.slice(before.length, masked.length - after.length);
    if (stretch && masked.startsWith(before) && masked.endsWith(after) && replaced(stretch, inner)) stretch = inner;
    out += stretch + after;
    pos = after ? marks[i]!.index + after.length : text.length;
  }
  return out;
}

/** The first pass and the patterns the second pass runs, as JavaScript or as agentd's Python reads the text. */
interface Reading { first: (text: string) => string; key: RegExp; after: RegExp; next: RegExp; fullWidth: RegExp; afterNamed: RegExp;
  nextLine: RegExp[]; lastAuthorization: RegExp[] }
const reading = (first: (text: string) => string, source: (pattern: string) => string): Reading => ({
  first, key: new RegExp(source(KEY.source), 'gud'), after: new RegExp(String.raw`\[已遮蔽:密钥\]${source(MARK_VALUE)}`, 'gud'),
  next: new RegExp(source(MARK_VALUE), 'yud'), fullWidth: new RegExp(source(FULL_WIDTH), 'gud'),
  afterNamed: new RegExp(source(AFTER_NAMED), 'gud'), nextLine: NEXT_LINE.map((pattern) => new RegExp(source(pattern), 'gud')),
  lastAuthorization: LAST_AUTHORIZATION.map((pattern) => new RegExp(source(pattern), 'gud')) });
const JAVASCRIPT = reading(redactFirstPass, (pattern) => pattern);
const PYTHON = reading(pythonFirstPass, asPython);

export function redactSecondPass(text: string, read: Reading = JAVASCRIPT): string {
  if (text.includes('[已遮蔽:') || SECOND_MARKERS.some((m) => pyLower(text).includes(m))) {
    for (;;) {
      const before = text;
      text = between(text, read.first);
      text = cover(text, keySpans(text, read.key));
      text = cover(text, afterKeySpans(text, read.after, read.next));
      text = cover(text, [...text.matchAll(read.fullWidth)].map((m) => valueSpan(m, ['named'])));
      text = cover(text, [...text.matchAll(read.afterNamed)].map((m) => m.indices!.groups!.run!));
      text = cover(text, prefixedSpans(text));
      text = cover(text, passwordSpans(text, read.nextLine));
      if (text === before) break;
    }
    text = cover(text, read.lastAuthorization.flatMap((pattern) => [...text.matchAll(pattern)]
      .map((m) => m.indices!.slice(1).findLast((span) => span !== undefined)!)));
  }
  return DIGITS.some((d) => text.includes(d)) ? groupedCards(text) : text;
}

/** Where each stretch between the markers of `out` stands in `out` and may stand in `text`, earliest and latest, `out`
 *  being `text` with stretches replaced by markers; null where it is not. */
function lineUp(text: string, out: string): { chunks: string[]; at: number[]; early: number[]; late: number[] } | null {
  const chunks = out.split(MARK), marks = [...out.matchAll(MARK)], last = chunks.length - 1;
  const at = [0, ...marks.map((m) => m.index + m[0].length)], early = [0], late = new Array<number>(chunks.length);
  if (last === 0) return out === text ? { chunks, at, early, late: [0] } : null;
  if (!text.startsWith(chunks[0]!) || !text.endsWith(chunks[last]!)) return null;
  for (let i = 1; i <= last; i++) {
    const from = early[i - 1]! + chunks[i - 1]!.length;
    const found = i < last ? text.indexOf(chunks[i]!, from) : text.length - chunks[i]!.length;
    if (found < from) return null;
    early.push(found);
  }
  late[last] = early[last]!;
  for (let i = last - 1; i > 0; i--) late[i] = text.lastIndexOf(chunks[i]!, late[i + 1]! - chunks[i]!.length);
  late[0] = 0;
  return { chunks, at, early, late };
}

/** `out` with every character of `text` another reading `python`, agentd's here, may hide hidden too. A character of
 *  `out` is hidden where any place it may stand in `text` is one `python` may hide; all of `out` where it does not line up. */
export function hideAlso(text: string, out: string, python: string): string {
  const o = lineUp(text, out), p = lineUp(text, python);
  if (o === null) return cover(out, [[0, out.length]]);
  const shown = new Uint8Array(text.length);
  p?.chunks.forEach((chunk, i) => shown.fill(1, p.late[i], p.early[i]! + chunk.length));
  const hidden = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) hidden[i + 1] = hidden[i]! + 1 - shown[i]!;
  const spans: [number, number][] = [];
  o.chunks.forEach((chunk, i) => {
    for (let d = 0; d < chunk.length; d++) {
      if (hidden[o.late[i]! + d + 1]! - hidden[o.early[i]! + d]! === 0) continue;
      // Whole characters: a run takes both halves of a surrogate pair.
      const start = o.at[i]! + d - (d > 0 && /[\udc00-\udfff]/.test(chunk[d]!) ? 1 : 0);
      const end = o.at[i]! + d + (/[\ud800-\udbff]/.test(chunk[d]!) ? 2 : 1);
      const top = spans[spans.length - 1];
      if (top !== undefined && start <= top[1]) top[1] = Math.max(top[1], end);
      else spans.push([start, end]);
    }
  });
  return cover(out, spans);
}

export function redactText(text: string): string {
  const out = redactSecondPass(redactFirstPass(text));
  // Where JavaScript and agentd read the text apart, what agentd's reading hides is hidden too.
  return READ_APART.test(text) ? hideAlso(text, out, redactSecondPass(pythonFirstPass(text), PYTHON)) : out;
}

// ---- Scene readings

/** `window` and `displays` in helper (CG global) coordinates. A zoomed window leaves the menu bar out, so it doesn't count. */
export function coversDisplay(window: Rect, displays: readonly Rect[]): boolean {
  return displays.some((d) => d.x >= window.x && d.y >= window.y && d.x + d.width <= window.x + window.width
    && d.y + d.height <= window.y + window.height);
}

/** `screenModeDecides` (the platform's `screenModeDecidesFullscreen`): Windows's helper tells a maximized window from a
 *  fullscreen one, which bounds alone cannot where no taskbar is shown. Without a screen_mode the bounds decide. */
function fullscreen(bounds: Rect | null, mode: ScreenMode | null, displays: readonly Rect[], screenModeDecides: boolean): boolean {
  if (screenModeDecides && mode !== null) return mode === 'fullscreen' || mode === 'exclusive';
  return bounds !== null && coversDisplay(bounds, displays);
}

/** One state per device, null when unread: unknown unless some is known active or all are known idle. */
function anyActive(states: readonly (boolean | null)[]): boolean | null {
  if (states.includes(true)) return true;
  return states.includes(null) ? null : false;
}

/** The helper's `audio_client`; `app` is its app name, for the blacklist. */
interface AudioClient { pid: number; bundleId: string | null; app: string | null; runningInput: boolean; runningOutput: boolean | null }

/** Whether the front process plays audio, null when unknown. */
export function frontAudioOut(clients: readonly AudioClient[], frontPid: number | null): boolean | null {
  return frontPid === null ? null : anyActive(clients.filter((c) => c.pid === frontPid).map((c) => c.runningOutput));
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

/** Seconds others than a call app must keep the mic before it counts as a call: voice input holds it for minutes. */
const CALL_MIC_AFTER = 300;
/** macOS bundle ids and Windows app ids of call apps: their mic use is a call at once. */
const CALL_APPS = new Set(['us.zoom.xos', 'com.microsoft.teams2', 'com.microsoft.teams', 'com.apple.FaceTime', 'com.tencent.meeting',
  'com.bytedance.macos.feishu', 'com.electron.lark', 'Cisco-Systems.Spark',
  'zoom.exe', 'ms-teams.exe', 'teams.exe', 'msteams', 'wemeetapp.exe', 'feishu.exe', 'lark.exe', 'webex.exe']);

/** A packaged app is looked up by its package name, the lower-case part of its AUMID before `_` (new Teams: package MSTeams,
 *  family MSTeams_8wekyb3d8bbwe, per Microsoft's new Teams deployment docs), as agentd's behavior._windows_id does. */
function isCallApp(bundleId: string): boolean {
  return CALL_APPS.has(bundleId) || (bundleId.includes('!') && CALL_APPS.has(bundleId.toLowerCase().split('!')[0].split('_')[0]));
}

/** Whether the mic is in a call: a call app records, from whichever microphone, or others than this shell have kept the mic
 *  for CALL_MIC_AFTER. Times in Unix seconds. */
export class CallMic {
  private since: number | null = null;

  update(ts: number, micActive: boolean | null, clients: readonly AudioClient[] | null, ownPids: readonly number[]): boolean | null {
    const recording = clients?.filter((a) => a.runningInput) ?? [];
    const others = recording.filter((a) => !ownPids.includes(a.pid));
    const call = others.some((a) => a.bundleId !== null && isCallApp(a.bundleId));
    if (micActive !== true || (recording.length > 0 && others.length === 0)) {
      this.since = null;
      return call || (micActive === null ? null : false);
    }
    this.since ??= ts;
    return call || ts - this.since >= CALL_MIC_AFTER;
  }
}

/** Sliding counts over the last 60 s, from counter deltas between samples and front bundle changes. */
export class InputActivity {
  private last: InputCounters | null = null;
  private lastBundle: string | null = null;
  private steps: { ts: number; keys: number; clicks: number; scrolls: number; moves: number; switches: number }[] = [];

  private lastTs = 0;

  /** A null bundle (no front app) is skipped, so A, none, A is not a switch. Counters are UInt32s that wrap. The helper's
   *  counters run while nothing records, so a step over a gap longer than the shortest window starts a fresh baseline. */
  record(ts: number, c: InputCounters, frontBundleId: string | null, idles: InputIdles): InputSnapshot {
    const step = { ts, keys: 0, clicks: 0, scrolls: 0, moves: 0, switches: 0 };
    const p = this.last;
    if (p !== null && ts - this.lastTs <= 10) {
      step.keys = (c.keys - p.keys) >>> 0;
      step.clicks = ((c.leftClicks - p.leftClicks) >>> 0) + ((c.rightClicks - p.rightClicks) >>> 0);
      step.scrolls = (c.scrolls - p.scrolls) >>> 0;
      step.moves = (c.moves - p.moves) >>> 0;
    }
    this.last = c;
    this.lastTs = ts;
    if (frontBundleId !== null) {
      if (this.lastBundle !== null && this.lastBundle !== frontBundleId) step.switches = 1;
      this.lastBundle = frontBundleId;
    }
    this.steps = this.steps.filter((s) => ts - s.ts < 60);
    this.steps.push(step);
    const sum = (window: number, key: 'keys' | 'clicks' | 'scrolls' | 'moves' | 'switches') =>
      this.steps.filter((s) => ts - s.ts < window).reduce((n, s) => n + s[key], 0);
    return { idles, keys10s: sum(10, 'keys'), keys60s: sum(60, 'keys'), clicks10s: sum(10, 'clicks'), scrolls30s: sum(30, 'scrolls'),
      moves10s: sum(10, 'moves'), switches60s: sum(60, 'switches'), nearClicks10s: null };
  }
}

// ---- Presence

/** A `presence.edge` event: lock and unlock as they are; the system and display ones go to the sleep state. */
export function helperEdge(edge: unknown): { lock: boolean } | { system: boolean } | { display: boolean } | null {
  switch (edge) {
    case 'lock': return { lock: true };
    case 'unlock': return { lock: false };
    case 'sleep': return { system: true };
    case 'wake': return { system: false };
    case 'display_sleep': return { display: true };
    case 'display_wake': return { display: false };
    default: return null;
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

/** Lets each edge through once: a repeat of the last edge on its pair within `DEBOUNCE` seconds yields nothing, as when a
 *  notification and the lock read report the same lock. */
export class PresenceEdges {
  static readonly DEBOUNCE = 2;
  private lastLock: { edge: PresenceEdge; ts: number } | null = null;
  private lastSleep: { edge: PresenceEdge; ts: number } | null = null;

  observe(edge: PresenceEdge, ts: number): PresenceEdge | null {
    const lockPair = edge === 'lock' || edge === 'unlock';
    const last = lockPair ? this.lastLock : this.lastSleep;
    if (last !== null && last.edge === edge && ts - last.ts < PresenceEdges.DEBOUNCE) return null;
    if (lockPair) this.lastLock = { edge, ts };
    else this.lastSleep = { edge, ts };
    return edge;
  }
}

/** AttentionBeats: a beat each `interval` ms while running, none while paused, where each `PAUSED_INTERVAL_MS` only polls the lock, and one
 *  at once when the pause ends. `every` runs `fn` each `ms` until the returned function is called. */
export class AttentionBeats {
  static readonly PAUSED_INTERVAL_MS = 15_000;
  paused = false;
  private readonly beat: () => void;
  private readonly poll: () => void;
  private readonly every: (ms: number, fn: () => void) => () => void;
  private readonly interval: number;
  private cancel: (() => void) | null = null;

  constructor(beat: () => void, poll: () => void, every: (ms: number, fn: () => void) => () => void, interval: number) {
    this.beat = beat;
    this.poll = poll;
    this.every = every;
    this.interval = interval;
  }

  get running(): boolean {
    return this.cancel !== null;
  }

  start(): void {
    if (this.cancel !== null) return;
    this.cancel = this.every(this.paused ? AttentionBeats.PAUSED_INTERVAL_MS : this.interval, () => this.tick());
  }

  stop(): void {
    this.cancel?.();
    this.cancel = null;
  }

  tick(): void {
    if (this.paused) this.poll();
    else this.beat();
  }

  setPaused(value: boolean): void {
    if (value === this.paused) return;
    this.paused = value;
    if (this.running) {
      this.cancel?.();
      this.cancel = this.every(value ? AttentionBeats.PAUSED_INTERVAL_MS : this.interval, () => this.tick());
      if (!value) this.beat();
    }
  }
}

// ---- The helper's reading

export interface RawWindow { windowId: number; pid: number; bounds: Rect; title: string | null; appName: string | null; appId: string | null }

export interface RawAttention {
  ts: number;
  front: { pid: number; name: string | null; appId: string | null; category: string | null; window: RawWindow | null;
    /** The focused window's AX title; null when the helper gave none (Windows does not). */
    focusedWindowTitle: string | null } | null;
  mouse: RawWindow | null;
  idleSeconds: number | null;
  locked: boolean;
  secureInput: boolean;
  focusRole: string | null;
  focusWindowRole: string | null;
  focusWindowSubrole: string | null;
  cameraActive: boolean | null;
  micActive: boolean | null;
  audioClients: AudioClient[] | null;
  inputCounters: InputCounters | null;
  inputIdles: InputIdles | null;
  videoPids: number[] | null;
  frontGpuBusy: number | null;
  captureIndicator: boolean | null;
  screenMode: ScreenMode | null;
}

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export function decodeRect(v: unknown): Rect | null {
  const o = asObject(v);
  if (!o) return null;
  const [x, y, width, height] = [finiteNumber(o.x), finiteNumber(o.y), finiteNumber(o.width), finiteNumber(o.height)];
  return x === null || y === null || width === null || height === null ? null : { x, y, width, height };
}

function decodeWindow(v: unknown): RawWindow | null {
  const o = asObject(v);
  const bounds = o && decodeRect(o.bounds);
  if (!o || !bounds || finiteNumber(o.window_id) === null || finiteNumber(o.pid) === null) return null;
  return { windowId: o.window_id as number, pid: o.pid as number, bounds, title: str(o.title), appName: str(o.app_name), appId: str(o.app_id) };
}

/** `attention.sample` by `ask`, asked once more when the helper does not know whether input is secure (`secure_input`
 *  null); the second answer stands. */
export async function sampleKnown(ask: () => Promise<HelperAnswer<'attention.sample'>>): Promise<HelperAnswer<'attention.sample'>> {
  const first = await ask();
  return first.ok && first.result.secure_input === null ? ask() : first;
}

/** `attention.sample`'s result; a field that is missing or of another type reads as null, but secure input that is not
 *  known false reads as on. */
export function decodeAttention(r: Record<string, unknown>): RawAttention {
  const front = asObject(r.front);
  const counters = asObject(r.input_counters), idles = asObject(r.input_idles);
  const c = counters && [finiteNumber(counters.keys), finiteNumber(counters.left_clicks), finiteNumber(counters.right_clicks), finiteNumber(counters.scrolls), finiteNumber(counters.moves)];
  const i = idles && [finiteNumber(idles.key), finiteNumber(idles.pointer), finiteNumber(idles.scroll), finiteNumber(idles.click)];
  return {
    ts: finiteNumber(r.ts) ?? 0,
    front: front && finiteNumber(front.pid) !== null
      ? { pid: front.pid as number, name: str(front.name), appId: str(front.app_id), category: str(front.category), window: decodeWindow(front.window),
        focusedWindowTitle: str(front.focused_window_title) }
      : null,
    mouse: decodeWindow(r.mouse_window),
    idleSeconds: finiteNumber(r.idle_s),
    locked: r.locked === true,
    secureInput: r.secure_input !== false,
    focusRole: str(r.focus_role),
    focusWindowRole: str(r.focus_window_role),
    focusWindowSubrole: str(r.focus_window_subrole),
    cameraActive: bool(r.camera_active),
    micActive: bool(r.mic_active),
    audioClients: Array.isArray(r.audio_clients)
      ? r.audio_clients.map(asObject).filter((a): a is Obj => a !== null && finiteNumber(a.pid) !== null).map((a) => ({
        pid: a.pid as number, bundleId: str(a.app_id), app: str(a.name), runningInput: a.running_input === true, runningOutput: bool(a.running_output),
      }))
      : null,
    inputCounters: c && c.every((n) => n !== null)
      ? { keys: c[0]!, leftClicks: c[1]!, rightClicks: c[2]!, scrolls: c[3]!, moves: c[4]! } : null,
    inputIdles: i && i.every((n) => n !== null) ? { key: i[0]!, pointer: i[1]!, scroll: i[2]!, click: i[3]! } : null,
    videoPids: Array.isArray(r.video_pids) ? r.video_pids.filter((p): p is number => typeof p === 'number') : null,
    frontGpuBusy: finiteNumber(r.front_gpu_busy),
    captureIndicator: bool(r.capture_indicator),
    screenMode: typeof r.screen_mode === 'string' && SCREEN_MODES.includes(r.screen_mode) ? r.screen_mode as ScreenMode : null,
  };
}

const ASKED = new Set(['com.apple.Safari', 'com.google.Chrome', 'chrome.exe', 'msedge.exe']);

/** Only these browsers are asked (`browser.front_tab`): Safari and Chrome on macOS, Chrome and
 *  Edge on Windows. */
export function browserAsks(bundleId: string | null): boolean {
  return bundleId !== null && ASKED.has(bundleId);
}

/** An app that is not mayBePrivate is known not incognito; another browser, a packaged app,
 *  or a tab that could not be read (no Automation grant, an error), is unknown. `reply` is the `browser.front_tab` answer,
 *  null when not asked; it tells about window `windowId` only when it names that window. */
export function browserState(bundleId: string | null, reply: HelperAnswer<'browser.front_tab'> | null, windowId: number | null): { host: string | null; incognito: boolean | null } {
  if (!mayBePrivate(bundleId)) return { host: null, incognito: false };
  if (reply === null || !reply.ok) return { host: null, incognito: null };
  if (windowId === null || reply.result.window_id !== windowId) return { host: null, incognito: null };
  return { host: normalHost(str(reply.result.url_host)), incognito: bool(reply.result.incognito) };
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
  sensed: { input: InputSnapshot | null; frontAudioOut: boolean | null };
  screenCaptured: boolean | null;
  screenModeDecides: boolean;
}

/** AttentionSampler.sample from the helper's reading. */
export function composeSample(raw: RawAttention, c: SampleContext): AttentionSample {
  const f = raw.front;
  const frontBounds = f?.window?.bounds ?? null;
  const front: AttentionWindow | null = f && {
    app: f.name, bundleId: f.appId, pid: f.pid, windowId: f.window?.windowId ?? null,
    // A window that may be incognito gets no title.
    title: mayBePrivate(f.appId) && c.browser.incognito !== false ? null : chooseTitle(f.focusedWindowTitle, f.window?.title ?? null),
    urlHost: c.browser.host, category: f.category,
  };
  const mouse: AttentionWindow | null = raw.mouse && {
    app: raw.mouse.appName, bundleId: raw.mouse.appId, pid: raw.mouse.pid, windowId: raw.mouse.windowId, title: null, urlHost: null,
  };
  const focusWindow = raw.focusWindowRole === null && raw.focusWindowSubrole === null ? null
    : { role: raw.focusWindowRole, subrole: raw.focusWindowSubrole };
  return {
    ts: raw.ts, front, frontIncognito: f ? c.browser.incognito : false, mouse, idleSeconds: raw.idleSeconds, locked: raw.locked,
    asleep: c.asleep, focusRole: raw.focusRole, secureInput: raw.secureInput,
    fullscreen: fullscreen(frontBounds, raw.screenMode, c.displays, c.screenModeDecides),
    cameraActive: raw.cameraActive, micActive: raw.micActive, userSpeaking: c.userSpeaking, focusWindow,
    input: c.sensed.input, frontAudioOut: c.sensed.frontAudioOut,
    frontVideo: f && raw.videoPids ? raw.videoPids.includes(f.pid) : null,
    frontGpu: f ? raw.frontGpuBusy : null,
    screenCaptured: c.screenCaptured, screenMode: raw.screenMode, edge: null, frontBounds,
  };
}

// ---- The heartbeat body

const TITLE_MAX = 256;

/** Body of `POST /context/attention`. agentd rejects a non-object `front`, so a missing front window is sent with every
 *  field null. Her own front window is hidden like a blacklisted one, with `own: true` so agentd can tell them apart. */
export function attentionPayload(s: AttentionSample, rules: BlacklistRules, ownPids: readonly number[], redact: boolean): Record<string, unknown> {
  const hidden = { app: '<hidden>' };
  let front: Record<string, unknown>;
  let hiddenFrontId: number | null = null;
  let frontHidden = false;
  if (s.front && ((s.frontIncognito === true && rules.incognito) || hides(rules, s.front, ownPids))) {
    front = own(s.front, ownPids) ? { ...hidden, own: true } : hidden;
    hiddenFrontId = s.front.windowId;
    frontHidden = true;
  } else if (s.front && s.frontIncognito === null && mayBePrivate(s.front.bundleId)) {
    // Incognito state unknown (always for Safari): only the app, as content capture blocks it as browser_unknown.
    front = { app: s.front.app, bundle_id: s.front.bundleId };
  } else {
    const w = s.front ?? { app: null, bundleId: null, pid: null, windowId: null, title: null, urlHost: null };
    // agentd truncates by code points, so the title is cut the same way.
    const title = w.title === null ? null : [...(redact ? redactText(w.title) : w.title)].slice(0, TITLE_MAX).join('');
    front = { app: w.app, bundle_id: w.bundleId, pid: w.pid, window_id: w.windowId, title, url_host: w.urlHost };
    if (w.category != null) front.category = w.category;
    if (s.secureInput) delete front.title;
  }
  let mouse: Record<string, unknown> | null = null;
  if (s.mouse) {
    const w = s.mouse;
    const hide = hides(rules, w, ownPids) || (hiddenFrontId !== null && w.windowId === hiddenFrontId);
    mouse = hide ? hidden : { app: w.app, bundle_id: w.bundleId, pid: w.pid, window_id: w.windowId };
  }
  const payload: Record<string, unknown> = {
    ts: s.ts, front, mouse, idle_s: s.idleSeconds, locked: s.locked, asleep: s.asleep, focus_role: s.focusRole, secure_input: s.secureInput,
  };
  const optional: [string, unknown][] = [
    ['fullscreen', s.fullscreen], ['camera_active', s.cameraActive], ['mic_active', s.micActive], ['user_speaking', s.userSpeaking],
    ['front_audio_out', s.frontAudioOut], ['front_video', s.frontVideo], ['front_gpu', s.frontGpu],
    ['screen_captured', s.screenCaptured], ['screen_mode', s.screenMode], ['edge', s.edge],
  ];
  for (const [key, value] of optional) if (value !== null) payload[key] = value;
  payload.focus_window = !frontHidden && s.focusWindow ? { role: s.focusWindow.role, subrole: s.focusWindow.subrole } : null;
  if (s.input) {
    const i = s.input;
    const input: Record<string, unknown> = {
      key_idle_s: i.idles.key, pointer_idle_s: i.idles.pointer, scroll_idle_s: i.idles.scroll, click_idle_s: i.idles.click,
      keys_10s: i.keys10s, keys_60s: i.keys60s, clicks_10s: i.clicks10s, scrolls_30s: i.scrolls30s, moves_10s: i.moves10s,
      switches_60s: i.switches60s,
    };
    if (i.nearClicks10s !== null) input.near_clicks_10s = i.nearClicks10s;
    payload.input = input;
  }
  return payload;
}

/** What the coarse beat needs besides the helper's reading. */
export interface CoarseContext {
  /** `screens.list` frames, in helper coordinates. */
  displays: readonly Rect[];
  asleep: boolean;
  edge: PresenceEdge | null;
  userSpeaking: boolean | null;
  screenCaptured: boolean | null;
  /** CallMic's reading. */
  callMic: boolean | null;
  input: InputSnapshot | null;
  screenModeDecides: boolean;
}

/** Body of `POST /user/coarse`, sent whether or not screen awareness is on: each key named here, so no app, window, title
 *  or text can get in. `input` only while `sense_input_counts` is on. */
export function coarseBeat(raw: RawAttention, c: CoarseContext, sensing: { input: boolean }): Record<string, unknown> {
  const f = raw.front;
  const bounds = f?.window?.bounds ?? null;
  const body: Record<string, unknown> = {
    ts: raw.ts, idle_s: raw.idleSeconds, locked: raw.locked, asleep: c.asleep, edge: c.edge,
    fullscreen: fullscreen(bounds, raw.screenMode, c.displays, c.screenModeDecides),
    front_video: f && raw.videoPids ? raw.videoPids.includes(f.pid) : null,
    front_audio_out: raw.audioClients && frontAudioOut(raw.audioClients, f?.pid ?? null),
    front_gpu: f ? raw.frontGpuBusy : null,
    camera_active: raw.cameraActive,
    mic_active: c.callMic,
    screen_captured: c.screenCaptured, screen_mode: raw.screenMode, user_speaking: c.userSpeaking,
  };
  if (sensing.input && c.input) {
    const i = c.input;
    body.input = { key_idle_s: i.idles.key, pointer_idle_s: i.idles.pointer, keys_10s: i.keys10s, keys_60s: i.keys60s, switches_60s: i.switches60s };
  }
  return body;
}

// ---- Reflex and log lines

/** C3's global y of a helper rect's top and height (main display's top left, y down), or of a point at height 0, which
 *  also takes a C3 point back; `mainHeight` is the main display's height. index.ts gives the one of its platform. */
export type HelperY = (top: number, height: number, mainHeight: number) => number;

/** macOS: C3 is in AppKit points, y up from the main display's bottom left. */
export const appKitY: HelperY = (top, height, mainHeight) => mainHeight - top - height;

/** Windows: C3 is in the helper's own physical pixels, y down. */
export const helperY: HelperY = (top) => top;

/** A rect in helper coordinates in C3 global points; `mainHeight` is the main display's height. */
function toAppKit(r: Rect, mainHeight: number, y: HelperY): Rect {
  return { x: r.x, y: y(r.y, r.height, mainHeight), width: r.width, height: r.height };
}

export interface ReflexState { kind: 'video' | 'game'; rect: Rect }

/** "video" while the front app plays one, "game" for a games-category app or a fullscreen window that kept the GPU busy for
 *  3 beats; null otherwise. Rects in C3 global points. */
export class Reflex {
  /** A saturating Metal loop reads about 0.4 of wall time on the Mac it was measured on. */
  static readonly GAME_GPU = 0.2;
  private gpuBeats = 0;
  private readonly y: HelperY;

  constructor(y: HelperY) {
    this.y = y;
  }

  /** `videoRect`: `ax.video_rect` of the front app, in helper coordinates; null when not read or none. */
  update(s: AttentionSample, mainHeight: number | null, videoRect: Rect | null): ReflexState | null {
    this.gpuBeats = s.fullscreen === true && (s.frontGpu ?? 0) >= Reflex.GAME_GPU ? this.gpuBeats + 1 : 0;
    if (mainHeight === null) return null;
    const frame = s.frontBounds && toAppKit(s.frontBounds, mainHeight, this.y);
    if (s.frontVideo === true && s.front?.pid != null) {
      const rect = videoRect ? toAppKit(videoRect, mainHeight, this.y) : frame;
      if (rect) return { kind: 'video', rect };
    }
    if (frame && (s.front?.category?.endsWith('games') === true || this.gpuBeats >= 3)) return { kind: 'game', rect: frame };
    return null;
  }
}

const flag = (v: boolean | null) => (v === null ? 'nil' : String(v));

export function gateLine(s: AttentionSample): string {
  return `ATTENTION gate fullscreen=${flag(s.fullscreen)} camera=${flag(s.cameraActive)} mic=${flag(s.micActive)} speaking=${flag(s.userSpeaking)}`;
}

export function focusLine(s: AttentionSample): string {
  return s.focusWindow ? `ATTENTION focus_window role=${s.focusWindow.role ?? 'nil'} subrole=${s.focusWindow.subrole ?? 'nil'}` : 'ATTENTION focus_window nil';
}
