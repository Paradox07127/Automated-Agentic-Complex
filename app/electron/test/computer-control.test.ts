// src/common/computer-control.ts: which app and window a request may reach, and what of a window's text goes out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BlacklistRules, HIDE_ALL, parseBlacklist } from '../src/common/attention.ts';
import { actParams, chooseApp, ControlError, type ControlReadState, controlRefusal, type ControlTarget,
  decodeApps, helperFailure, type RunningApp } from '../src/common/computer-control.ts';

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

test('chooseApp: exactly one running app, never this shell, never one with neither an id nor a file', () => {
  assert.equal(chooseApp(APPS, 702, null, [50]).launchedAt, 1000);
  assert.equal(chooseApp(APPS, null, 'com.apple.TextEdit', [50]).pid, 702);
  assert.equal(code(() => chooseApp(APPS, null, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 50, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 60, null, [50, 60])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 61, null, [50])), 'target_ambiguous');
  assert.equal(code(() => chooseApp(APPS, 702, 'com.apple.Notes', [50])), 'target_ambiguous');
});

test('a program outside an app bundle is chosen by its pid or its name, and the exclusion list keeps it out by that name', () => {
  const apps = decodeApps({ apps: [{ pid: 7, name: 'viewer', app_id: null, path: '/opt/tools/viewer', regular: true, launched_at: null }] });
  const app = chooseApp(apps, 7, null, []);
  assert.equal(chooseApp(apps, null, 'Viewer', []), app);
  assert.equal(code(() => chooseApp(apps, 7, null, [7])), 'target_ambiguous');
  assert.equal(appRefusal(app, parseBlacklist({}), []), null);
  assert.equal(appRefusal(app, parseBlacklist({ app_names: ['Viewer'] }), [])?.code, 'blacklisted');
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
  const open = parseBlacklist({});
  const sites = parseBlacklist({ domains: ['bank.com'] });
  for (const app of [packaged!, plain!]) {
    const page = (host: string | null, incognito: boolean | null) =>
      controlRefusal(app, { title: 'news', tab: { host, incognito } }, false, readState(sites, []))?.code ?? null;
    assert.equal(appRefusal(app, sites, []), null, 'a browser is not refused before its page is known');
    assert.deepEqual([page('docs.com', false), page('docs.com', null), page('', null), page('docs.com', true), page(null, null), page('my.bank.com', false)],
    [null, null, null, 'private_window', 'page_unreadable', 'blacklisted'], app.appId);
  }
  assert.equal(titleRefusal(other!, 'notes.txt', open, []), null);
  assert.equal(appRefusal(other!, parseBlacklist({ bundle_ids: ['notepad.exe'] }), [])?.code, 'blacklisted');
});

const readState = (rules: BlacklistRules, ownPids: number[]): ControlReadState =>
  ({ purpose: 'control', rules, ownPids, readPlugin: true, screenOff: false });
/** controlRefusal before a window is chosen, and for a window's title. */
const appRefusal = (app: RunningApp, rules: BlacklistRules, ownPids: number[]) => controlRefusal(app, null, false, readState(rules, ownPids));
const titleRefusal = (app: RunningApp, title: string | null, rules: BlacklistRules, ownPids: number[]) =>
  controlRefusal(app, { title, tab: { host: null, incognito: false } }, false, readState(rules, ownPids));

test('an app is controlled unless a title rule excludes its window', () => {
  const app = (pid: number) => APPS.find((a) => a.pid === pid)!;
  const allowed = parseBlacklist({ titles: ['bank'] });
  assert.equal(appRefusal(app(702), allowed, []), null);
  assert.equal(titleRefusal(app(702), 'notes.txt', allowed, []), null);
  assert.equal(titleRefusal(app(702), 'my bank.txt', allowed, [])?.code, 'blacklisted');
  assert.equal(titleRefusal(app(702), null, allowed, [])?.code, 'blacklisted', 'an untitled window under a title rule');
  assert.equal(appRefusal(app(702), HIDE_ALL, [])?.code, 'blacklisted');
});

test('the shell distinguishes missing accessibility permission from blocked input, an elevated window and an old snapshot', () => {
  assert.equal(helperFailure('permission_denied', '').code, 'ax_permission_required');
  for (const c of ['secure_element', 'secure_input', 'elevated_window', 'stale_snapshot']) assert.equal(helperFailure(c, '').code, c);
});
