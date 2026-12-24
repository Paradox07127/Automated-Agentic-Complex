// src/common/computer-control.ts: which app and window a request may reach, and what of a window's text goes out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../src/common/attention.ts';
import { actParams, chooseApp, ControlError, type ControlReadState, controlRefusal, type ControlTarget,
  decodeApps, helperFailure, observedTree, type RunningApp } from '../src/common/computer-control.ts';

const T: ControlTarget = { bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, launchedAt: 1000, frame: { x: 0, y: 25, width: 800, height: 600 } };

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ControlError, String(e));
    return e.code;
  }
  return 'none';
};

test('an act on an element the snapshot has not got, or outside the window, is refused; a scroll goes at most 600', () => {
  for (const [action, params, why] of [
    ['press', { element_id: 'e9' }, 'element_required'], ['set_value', { element_id: 'e9', text: 'x' }, 'invalid_text'],
    ['key', { element_id: 'e9', key: 'a' }, 'element_required'], ['click', { x: T.frame.width, y: 10 }, 'invalid_point'],
    ['click', { x: -1, y: 10 }, 'invalid_point'], ['drag', { x: 1, y: 1, to_x: 1, to_y: T.frame.height }, 'invalid_point'],
  ] as const) assert.equal(code(() => actParams('o', action, params, T.frame, false)), why, action);
  assert.equal(actParams('o', 'scroll', { x: 1, y: 1, delta_y: -900 }, T.frame, false).delta_y, -600);
});

const APPS: RunningApp[] = decodeApps({ apps: [
  { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', launched_at: 1000 },
  { pid: 900, name: 'Safari', app_id: 'com.apple.Safari' },
  { pid: 50, name: 'Endfield', app_id: 'local.agenticcomplex.companion' },
  { pid: 60, name: 'Helper', app_id: 'x.helper' },
  { pid: 61, name: 'NoBundle', app_id: '' },
] });

test('chooseApp: exactly one running app, never this shell, never one without a bundle id', () => {
  assert.equal(chooseApp(APPS, 702, null, [50]).launchedAt, 1000);
  assert.equal(chooseApp(APPS, null, 'com.apple.TextEdit', [50]).pid, 702);
  assert.equal(code(() => chooseApp(APPS, null, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 50, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 60, null, [50, 60])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 61, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 702, 'com.apple.Notes', [50])), 'target_ambiguous');
});

test('chooseApp on Windows: the exe name in any case or the name the user sees, whole, never one of two', () => {
  const apps = decodeApps({ apps: [
    { pid: 1, name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', regular: true, launched_at: 1,
      path: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad\\Notepad.exe' },
    { pid: 2, name: 'Form', app_id: 'form.exe', path: 'C:\\Form.exe', regular: true, launched_at: 1 },
    { pid: 3, name: 'Form', app_id: 'form.exe', path: 'C:\\Form.exe', regular: true, launched_at: 1 },
    { pid: 4, name: 'notepad', app_id: 'notepad.exe', path: 'C:\\Windows\\notepad.exe', regular: false, launched_at: 1 },
  ] });
  for (const named of ['notepad.exe', 'Notepad.exe', '记事本', 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App']) assert.equal(chooseApp(apps, null, named, []).pid, 1, named);
  assert.equal(chooseApp(apps, 3, 'FORM.EXE', []).pid, 3);
  for (const named of ['form.exe', 'pad.exe', '记事']) assert.equal(code(() => chooseApp(apps, null, named, [])), 'target_ambiguous', named);
});

test('controlRefusal: a packaged app whose exe is a browser\'s is judged by its page as the plain browser is; one excluded by its exe name is refused', () => {
  const [packaged, plain, other] = decodeApps({ apps: [
    { pid: 1, name: 'Chrome', app_id: 'Google.ChromeStore_abc!App', path: 'C:\\Program Files\\WindowsApps\\Google.Chrome\\chrome.exe', regular: true },
    { pid: 2, name: 'Chrome', app_id: 'chrome.exe', path: 'C:\\Chrome\\chrome.exe', regular: true },
    { pid: 3, name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', path: 'C:\\Program Files\\WindowsApps\\Notepad\\Notepad.exe' },
  ] });
  const open = parseBlacklist({ mode: 'deny' });
  const sites = parseBlacklist({ mode: 'deny', domains: ['bank.com'] }), only = parseBlacklist({ mode: 'allow', allow: { domains: ['docs.com'] } });
  for (const app of [packaged!, plain!]) {
    const page = (host: string | null, incognito: boolean | null, rules = sites) =>
      controlRefusal(app, { title: 'news', tab: { host, incognito } }, false, readState(rules, []))?.code ?? null;
    assert.equal(appRefusal(app, only, []), null, 'a browser is not refused before its page is known');
    assert.deepEqual([page('docs.com', false), page('docs.com', null), page('', null), page('docs.com', true), page(null, null), page('my.bank.com', false),
      page('docs.com', false, only), page('news.com', false, only)],
    [null, null, null, 'private_window', 'page_unreadable', 'blacklisted', null, 'blacklisted'], app.appId);
  }
  assert.equal(titleRefusal(other!, 'notes.txt', open, []), null);
  assert.equal(appRefusal(other!, parseBlacklist({ mode: 'deny', bundle_ids: ['notepad.exe'] }), [])?.code, 'blacklisted');
});

const readState = (rules: BlacklistRules, ownPids: number[]): ControlReadState =>
  ({ purpose: 'control', rules, ownPids, readPlugin: true, screenOff: false, redact: true });
/** controlRefusal before a window is chosen, and for a window's title. */
const appRefusal = (app: RunningApp, rules: BlacklistRules, ownPids: number[]) => controlRefusal(app, null, false, readState(rules, ownPids));
const titleRefusal = (app: RunningApp, title: string | null, rules: BlacklistRules, ownPids: number[]) =>
  controlRefusal(app, { title, tab: { host: null, incognito: false } }, false, readState(rules, ownPids));

test('in allow mode an app allowed by its name is controlled unless a title rule excludes its window', () => {
  const app = (pid: number) => APPS.find((a) => a.pid === pid)!;
  const allowed = parseBlacklist({ mode: 'allow', title_patterns: ['bank'], allow: { app_names: [app(702).name] } });
  assert.equal(appRefusal(app(702), allowed, []), null);
  assert.equal(titleRefusal(app(702), 'notes.txt', allowed, []), null);
  assert.equal(titleRefusal(app(702), 'my bank.txt', allowed, [])?.code, 'blacklisted');
  assert.equal(titleRefusal(app(702), null, allowed, [])?.code, 'blacklisted', 'an untitled window under a title rule');
  assert.equal(appRefusal(app(702), EMPTY_BLACKLIST, [])?.code, 'blacklisted');
});

const seen = (tree: string) => observedTree({ snapshot_id: 'o', target: { pid: 1, app_id: 'a', window_id: 1, bounds: T.frame, launched_at: 1 },
  tree, mode: 'full', lines: 1, truncated: false, elements: [], focused: null, selected_text: null, pointer: null }, true);

test('observedTree: a value\'s escaped line breaks are read as breaks too, and what either reading hides is hidden', () => {
  const line = '12 text field Notes, Value: 卡号\\n4111 1111 1111 1111\\ncurl -H x\\nBearer abcdef0123456789xyz\\npassword:\\nhunter22';
  assert.equal(seen(line).tree,
    '12 text field Notes, Value: 卡号\\n[已遮蔽:银行卡]\\ncurl -H x\\nBearer [已遮蔽:密钥]\\npassword:[已遮蔽:密钥]');
});

test('observedTree: a private key block given line by line loses the text of each of its lines, a cut one to the tree\'s end', () => {
  const key = '[已遮蔽:私钥]';
  const tree = '1 AXStaticText "-----BEGIN RSA PRIVATE KEY-----"\n~\t2 AXStaticText "MIIEowIBAAKCAQEAx1y2z3KEYBODY"\n'
    + '3 AXStaticText "-----END RSA PRIVATE KEY-----"\n4 AXButton "OK"\n5 AXStaticText "-----BEGIN OPENSSH PRIVATE KEY-----"\n6 b3BlbnNzaC1rZXk';
  assert.equal(seen(tree).tree,
    `1 AXStaticText "${key}\n~\t2 ${key}\n3 ${key}"\n4 AXButton "OK"\n5 AXStaticText "${key}\n6 ${key}`);
});

test('observedTree: a PuTTY key file given line by line loses the text of each of its lines, to its Private-MAC line', () => {
  const key = '[已遮蔽:私钥]';
  const tree = '1 AXStaticText "PuTTY-User-Key-File-3: ssh-ed25519"\n2 AXStaticText "Encryption: none"\n'
    + '3 AXStaticText "Private-Lines: 1"\n4 AXStaticText "AAAAIGx0bXlzZWNyZXRrZXkxMjM0"\n5 AXStaticText "Private-MAC: 1b2c3d"\n6 AXButton "OK"';
  assert.equal(seen(tree).tree,
    `1 AXStaticText "${key}\n2 ${key}\n3 ${key}\n4 ${key}\n5 ${key}"\n6 AXButton "OK"`);
});

test('a password field, secure input, an administrator window and a gone snapshot refuse an act under a code of their own', () => {
  for (const c of ['secure_element', 'secure_input', 'elevated_window', 'stale_snapshot']) assert.equal(helperFailure(c, '').code, c);
});
