import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BlacklistFile, leftFromBefore, stopAwarenessOfOnlyListed } from '../src/main/attention/blacklist.ts';
import { appKitY, type AttentionSample, type BlacklistRules, browserAsks, browserState, CallMic, coarseBeat, composeSample, HIDE_ALL, hides, InputActivity,
  pageOwner, parseBlacklist, type RawAttention, Reflex, windowPart } from '../src/common/attention.ts';

const OWN = [4000];

/** `attention.sample`'s result as examples/ok-attention.ndjson has it: Safari in front, TextEdit under the mouse. */
function reply(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: 1763539200.25,
    front: {
      pid: 611, name: 'Safari', app_id: 'com.apple.Safari', category: 'public.app-category.productivity',
      window: { window_id: 812, pid: 611, bounds: { x: 0, y: 25, width: 1440, height: 875 }, layer: 0, alpha: 1, title: 'Release notes', app_name: 'Safari', app_id: 'com.apple.Safari' },
    },
    mouse_window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
    idle_s: 1.4, locked: false, secure_input: false,
    focus_role: 'AXTextArea', focus_window_role: 'AXWindow',
    focus_window_subrole: 'AXStandardWindow', camera_active: false, mic_active: null,
    audio_clients: [{ pid: 611, app_id: 'com.apple.Safari', name: 'Safari', running_input: false, running_output: true }],
    input_counters: { keys: 120345, left_clicks: 8812, right_clicks: 301, scrolls: 44120, moves: 991203 },
    input_idles: { key: 1.4, pointer: 0.2, scroll: 12, click: 3.5 },
    video_pids: [611], front_gpu_busy: null, capture_indicator: false, screen_mode: 'windowed',
    ...over,
  };
}

/** TextEdit in front, the default for rules that are not about browsers. */
const textEdit = (over: Record<string, unknown> = {}) => reply({
  front: {
    pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', category: 'public.app-category.productivity',
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
  },
  ...over,
});

const ctx = (o: Partial<Parameters<typeof composeSample>[1]> = {}): Parameters<typeof composeSample>[1] => ({
  browser: { host: null, incognito: false }, displays: [{ x: 0, y: 0, width: 1440, height: 900 }], asleep: false,
  userSpeaking: null, input: null, screenCaptured: null, screenModeDecides: false, ...o,
});

const sample = (r: Record<string, unknown>, o: Partial<Parameters<typeof composeSample>[1]> = {}) =>
  composeSample(r as RawAttention, ctx(o));

const payload = (s: AttentionSample, bl: BlacklistRules = parseBlacklist({})) => windowPart(s, bl, OWN);

test('a call app that records is a call at once; voice input by another app, a call app that only plays, and no reading are not', () => {
  const callApp = (app_id: string, running_input: boolean) =>
    sample(reply({ mic_active: true, audio_clients: [{ pid: 8, app_id, name: '', running_input, running_output: true }] })).callApp;
  assert.deepEqual([callApp('us.zoom.xos', true), callApp('com.example.dictation', true), callApp('us.zoom.xos', false)], [true, false, false]);
  assert.deepEqual(['com.microsoft.teams2.modulehost', 'com.electron.lark.helper', 'com.apple.avconferenced', 'com.electron.lark-notifier'].map((id) => callApp(id, true)),
    [true, true, true, false], 'the process of a call app that records for it');
  assert.equal(sample(reply({ audio_clients: null })).callApp, null);
});

test('a browser that records in one process and plays in another is in a call after 5 minutes', () => {
  const mic = new CallMic(), client = (pid: number, app_id: string, running_input: boolean) => ({ pid, app_id, name: '', running_input, running_output: !running_input });
  const read = (ts: number, other: string) => mic.update(ts, true, [client(8, 'com.example.browser', true), client(9, other, false)], OWN);
  const over = (from: number, to: number) => { for (let ts = from; ts < to; ts += 2) assert.equal(read(ts, 'com.example.browser'), false, `${ts}`); };
  over(0, 300);
  assert.deepEqual([read(300, 'com.example.browser'), read(301, 'com.example.player')], [true, false]);
  over(302, 500);
  over(900, 1000);
  over(400, 700);
  assert.equal(read(700, 'com.example.browser'), true, 'neither a time nobody looked nor a clock set back counts');
  assert.deepEqual([read(760, 'com.example.browser'), read(600, 'com.example.browser')], [true, true], 'nor does either end a call that is known');
  assert.deepEqual([mic.update(660, true, [client(9, 'com.example.player', true), client(9, 'com.example.player', false)], OWN), read(720, 'com.example.browser')],
    [false, false], 'another program after a time nobody looked is no part of it');
});

test('a clock set back drops the input of the time that now lies ahead', () => {
  const input = new InputActivity(), idles = { key: 1, pointer: 1, scroll: 1, click: 1 };
  const keys = (ts: number, n: number, app = 'a') => {
    const { keys10s, keys60s, switches60s } = input.record(ts, { keys: n, left_clicks: 0, right_clicks: 0, scrolls: 0, moves: 0 }, app, idles);
    return [keys10s, keys60s, switches60s];
  };
  keys(5000, 0);
  assert.deepEqual(keys(5002, 50, 'b'), [50, 50, 1]);
  assert.deepEqual([keys(1400, 60, 'b'), keys(1402, 65, 'b')], [[0, 0, 0], [5, 5, 0]]);
});

test('a list or bubble without a title shows the page of the browser window it touches, not of one elsewhere', () => {
  const at = (x: number, title: string | null) => ({ pid: 5, title, appId: 'com.google.Chrome', bounds: { x, y: 0, width: 400, height: 300 } });
  assert.equal(pageOwner([at(100, null), at(2000, 'Allowed'), at(0, 'Bank')], 0), 2);
  assert.equal(pageOwner([at(100, null), at(2000, 'Allowed')], 0), 0);
});

// ---- The front title

/** TextEdit in front with the AX title of its focused window (`front.focused_window_title`). */
const withAxTitle = (axTitle: string | null, windowTitle = 'notes.txt', id = 'com.apple.TextEdit') => textEdit({
  front: { ...(textEdit().front as Record<string, unknown>), app_id: id, focused_window_title: axTitle,
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: windowTitle } },
});

test('privacy: the AX title goes through the same rules: incognito, title rules, and else whole, for agentd to mask', () => {
  for (const incognito of [null, true]) {
    assert.equal(sample(withAxTitle('Secret tab', 'x', 'com.apple.Safari'), { browser: { host: null, incognito } }).front?.title, null);
  }
  assert.deepEqual(payload(sample(withAxTitle('Payroll 2026', 'notes.txt')), parseBlacklist({ titles: ['Payroll'] })).front, { app: '<hidden>' });
  const mail = sample(withAxTitle('From a.b@example.com', 'Inbox'));
  assert.equal((payload(mail).front as Record<string, unknown>).title, 'From a.b@example.com');
  assert.equal((payload(sample(withAxTitle('a'.repeat(300)))).front as Record<string, unknown>).title, 'a'.repeat(300));
  assert.equal('title' in (payload(sample({ ...withAxTitle('AX'), secure_input: true })).front as Record<string, unknown>), false);
});

// ---- Privacy: blacklist

const NOTES = { app: 'Notes', bundleId: 'com.apple.Notes', pid: 1, windowId: 1, title: null, urlHost: null };

test('blacklist: no file, or one whose lists cannot be read, hides every window; our own windows are hidden whatever it says', () => {
  for (const bl of [HIDE_ALL, parseBlacklist(null), parseBlacklist([]), parseBlacklist({ bundle_ids: ['com.secret', 5] }), parseBlacklist({ titles: 'x' })]) {
    assert.equal(hides(bl, NOTES, OWN), true);
    assert.equal(hides(bl, { ...NOTES, app: 'Safari', bundleId: 'com.apple.Safari', urlHost: 'github.com' }, OWN), true);
  }
  assert.deepEqual([{ pid: 4000 }, { bundleId: 'local.agenticcomplex.companion' }, { bundleId: 'agentic complex.exe' }, {}].map((o) => hides(parseBlacklist({}), { ...NOTES, ...o }, OWN)), [true, true, true, false]);
});

test('what an earlier version left: a list of the only windows to read hides every window until agentd forgets it and turns Screen Awareness off; a title pattern is told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blacklist-')), path = join(dir, 'blacklist.json'), config = join(dir, 'config.json');
  const plugins = () => (JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>).plugins;
  try {
    writeFileSync(config, JSON.stringify({ plugins: { screen_awareness: true, tasks: true } }));
    assert.deepEqual(leftFromBefore(path), { onlyListed: false, patterns: false });
    assert.equal(stopAwarenessOfOnlyListed(config, path), false);
    const allow = { bundle_ids: ['com.apple.Notes'], app_names: [], domains: [] };
    writeFileSync(path, JSON.stringify({ mode: 'allow', allow, app_names: ['WeChat'], title_patterns: ['工资'] }));
    const file = new BlacklistFile(path);
    assert.deepEqual(leftFromBefore(path), { onlyListed: true, patterns: false }, 'agentd keeps a rule without pattern characters as plain text');
    assert.equal(hides(file.rules(), NOTES, OWN), true);
    assert.equal(stopAwarenessOfOnlyListed(config, path), true);
    assert.deepEqual(plugins(), { screen_awareness: false, tasks: true });
    writeFileSync(path, JSON.stringify({ allow, app_names: ['WeChat'], title_patterns: ['工资'] }));
    assert.equal(stopAwarenessOfOnlyListed(config, path), false, 'once: switched on again it stays on');
    assert.equal(hides(file.rules(), NOTES, OWN), true, 'until agentd has kept that rule as plain text');
    writeFileSync(path, JSON.stringify({ allow, app_names: ['WeChat'], titles: ['工资'] }));
    assert.deepEqual([NOTES, { ...NOTES, app: 'WeChat' }].map((w) => hides(file.rules(), w, OWN)), [false, true]);
    writeFileSync(path, JSON.stringify({ mode: 'deny', title_patterns: ['工资\\d+'] }));
    assert.deepEqual(leftFromBefore(path), { onlyListed: false, patterns: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('payload: the mouse window is hidden when blacklisted or when it is the hidden front window', () => {
  const s = sample(reply({
    mouse_window: { window_id: 640, pid: 702, bounds: { x: 0, y: 0, width: 1, height: 1 }, title: 't', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
  }), { browser: { host: null, incognito: false } });
  assert.deepEqual(payload(s, parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] })).mouse, { app: '<hidden>' });
  const same = sample(textEdit());
  assert.deepEqual(payload(same, parseBlacklist({ titles: ['notes'] })).mouse, { app: '<hidden>' });
  assert.deepEqual(payload(s, parseBlacklist({ titles: ['t'] })).mouse, { app: '<hidden>' }, 'by its own title');
  assert.deepEqual(payload(same).mouse, { app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640 });
});

// ---- Privacy: incognito and browsers

test('browserState: the url_host is put in agentd\'s normal form, the lower-case A-label without the root dot', () => {
  const host = (url_host: string) => browserState({ appId: 'chrome.exe' }, { ok: true, result: { url_host, incognito: false, window_id: 1 } }, 1).host;
  // The Windows helper reads the address bar, which shows an IDN in Unicode.
  assert.equal(host('München.de'), 'xn--mnchen-3ya.de');
  assert.equal(host('Example.COM.'), 'example.com');
  assert.equal(host('a b'), null);
  const rules = parseBlacklist({ domains: ['xn--mnchen-3ya.de', 'example.com'] });
  for (const h of ['münchen.de', 'www.example.com.']) {
    const w = { app: 'Chrome', bundleId: 'chrome.exe', pid: 1, windowId: 1, title: null, urlHost: host(h) };
    assert.equal(hides(rules, w, OWN), true, h);
  }
});

test('a background read asks only the browsers that tell a private window; every other browser stays unknown', () => {
  assert.deepEqual(['com.google.Chrome', 'chrome.exe', 'msedge.exe', 'com.apple.Safari', 'org.mozilla.firefox', 'com.microsoft.edgemac', 'firefox.exe', null].map(browserAsks),
    [true, true, true, false, false, false, false, false]);
  for (const appId of ['com.apple.Safari', 'org.mozilla.firefox', 'net.librewolf.librewolf', 'com.vivaldi.Vivaldi.snapshot', 'firefox.exe'])
    assert.deepEqual(browserState({ appId }, null, 3), { host: null, incognito: null }, appId);
  assert.equal(browserState({ appId: 'com.apple.TextEdit' }, null, 3).incognito, false);
});

test('Windows: a packaged app reads like any other app, unless its program is a browser or not known', () => {
  const notepad = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
  for (const [appId, exe, unknown] of [
    [notepad, 'Notepad.exe', false], ['Microsoft.WindowsTerminal_8wekyb3d8bbwe!App', 'WindowsTerminal.exe', false], [notepad, null, true], [notepad, undefined, true],
    ['Mozilla.Firefox_n80bbvh6b1yt2!App', 'firefox.exe', true], ['TheBrowserCompany.Arc_ttt1ap7aakyb4!Arc', 'Arc.exe', true],
    ['TheBrowserCompany.Dia_ttt1ap7aakyb4!Dia', 'Dia.exe', true], ['DuckDuckGo.DesktopBrowser_ya2fgkz3nks94!App', 'DuckDuckGo.exe', true], ['Contoso.Store_8abcdefgh1234!App', 'Brave.exe', true],
  ] as const) {
    const browser = browserState({ appId, exe }, null, 3), at = `${appId} ${exe}`;
    assert.deepEqual(browser, { host: null, incognito: unknown ? null : false }, at);
    const s = sample(reply({ front: { pid: 9, name: 'App', app_id: appId, exe,
      window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'notes' } } }), { browser });
    assert.deepEqual([s.front?.title, (payload(s).front as Record<string, unknown>).title], unknown ? [null, undefined] : ['notes', 'notes'], at);
  }
});

// ---- The coarse beat

test('coarseBeat without a window part: names no app, window, title or text, and has only these keys', () => {
  const s = sample(reply({ front: { ...reply().front as object, focused_window_title: 'Bank — Statement' } }), { browser: { host: 'bank.com', incognito: false } });
  const body = coarseBeat({ ...s, input: { idles: { key: 1.4, pointer: 0.2, scroll: 12, click: 3.5 }, keys10s: 3, keys60s: 9, switches60s: 1 } }, true, 'lock', null);
  const sent = JSON.stringify(body);
  assert.deepEqual(Object.keys(body), ['ts', 'idle_s', 'locked', 'asleep', 'edge', 'fullscreen', 'front_video', 'front_audio_out', 'front_gpu', 'camera_active',
    'mic_active', 'screen_captured', 'screen_mode', 'user_speaking', 'input']);
  assert.deepEqual(Object.keys(body.input as object), ['key_idle_s', 'keys_10s', 'keys_60s', 'switches_60s']);
  for (const word of ['Safari', 'Release notes', 'Bank', 'bank.com', 'TextEdit', 'notes.txt', '812', '611', 'productivity']) assert.ok(!sent.includes(word), word);
});

test('fullscreen: Windows takes it from screen_mode, so a maximized window on a display without a taskbar is not; macOS from the bounds', () => {
  const covering = (mode: string | null) => textEdit({ screen_mode: mode,
    front: { pid: 702, name: 'Code', app_id: 'Code.exe', window: { window_id: 640, pid: 702, bounds: { x: 0, y: 0, width: 1440, height: 900 }, title: null } } });
  const read = (mode: string | null, screenModeDecides: boolean) => sample(covering(mode), { screenModeDecides }).fullscreen;
  assert.equal(read('windowed', true), false);
  assert.equal(read('fullscreen', true), true);
  assert.equal(read('exclusive', true), true);
  assert.equal(read(null, true), true);
  // macOS keeps reading the bounds whatever screen_mode says.
  assert.equal(read('windowed', false), true);
  assert.equal(sample(textEdit({ screen_mode: 'fullscreen' }), { screenModeDecides: false }).fullscreen, false);
});

test('payload: a blacklisted front window is sent as app <hidden> only, and focus_window is null', () => {
  const s = sample(textEdit());
  const p = payload(s, parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] }));
  assert.deepEqual(p.front, { app: '<hidden>' });
  assert.equal(p.focus_window, null);
});

test('a fullscreen app is a game while 3 of the last 5 beats were busy, one idle beat between them or not, and not once it leaves fullscreen', () => {
  const run = (beats: [gpu: number, full?: boolean][]) => {
    const reflex = new Reflex(appKitY);
    const screen = { x: 0, y: 0, width: 1440, height: 900 };
    return beats.map(([gpu, full = true]) => {
      const bounds = full ? screen : { ...screen, width: 800 };
      const front = { ...reply().front as Record<string, unknown>, window: { window_id: 1, pid: 702, bounds, title: null, app_name: 'x', app_id: 'x' } };
      return reflex.update(sample(reply({ front, front_gpu_busy: gpu, video_pids: [] })), 900, null)?.kind ?? null;
    });
  };
  assert.deepEqual(run([[0.4], [0], [0.4], [0.4], [0], [0], [0]]), [null, null, null, 'game', 'game', null, null]);
  assert.deepEqual(run([[0.4], [0.4], [0.4], [0.4, false], [0.4]]), [null, null, 'game', null, 'game']);
});
