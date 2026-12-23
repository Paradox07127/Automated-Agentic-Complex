// src/common/computer-control.ts: snapshots, what the plug-ins allow and the control host's request checks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist, type RawWindow } from '../src/common/attention.ts';
import { actParams, chooseApp, ControlError, type ControlReadState, controlRefusal, controlTokenPath, ControlSnapshots, type ControlTarget,
  decodeApps, helperFailure, lookalikes, observedTree, type RunningApp, SNAPSHOT } from '../src/common/computer-control.ts';
import { i18n, tKey } from '../src/common/i18n.ts';
import ops from '../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { UI_LANGUAGES } from '../../../protocol/i18n/language.mts';

const T: ControlTarget = { bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, launchedAt: 1000, frame: { x: 0, y: 25, width: 800, height: 600 } };
const NOW = 1_763_539_200;

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ControlError, String(e));
    return e.code;
  }
  return 'none';
};

test('snapshots live 60 s, only for the session and the window they were taken of, until invalidated', () => {
  assert.equal(SNAPSHOT.seconds, 60);
  const c = new ControlSnapshots();
  c.add('s1', T, NOW, 'o-1');
  assert.equal(code(() => c.validate('o-1', 's1', T, NOW + 59.9)), 'none');
  assert.equal(code(() => c.validate('o-1', 's1', T, NOW + 60)), 'stale_snapshot');
  assert.equal(code(() => c.validate('o-1', 's2', T, NOW)), 'stale_snapshot');
  assert.equal(code(() => c.validate('o-1', 's1', { ...T, windowId: 641 }, NOW)), 'stale_snapshot');
  assert.equal(code(() => c.validate('o-2', 's1', T, NOW)), 'stale_snapshot');
  c.invalidate();
  assert.equal(code(() => c.validate('o-1', 's1', T, NOW)), 'stale_snapshot');
});

test('actParams: each action needs its fields; the point must be inside the window', () => {
  const f = T.frame;
  assert.deepEqual(actParams('o', { action: 'press', element_id: 'e1' }, f, true), { snapshot_id: 'o', action: 'press', element_id: 'e1' });
  assert.equal(code(() => actParams('o', { action: 'press', element_id: 'e9' }, f, false)), 'element_required');
  assert.equal(code(() => actParams('o', { action: 'set_value', element_id: 'e1', text: 'x'.repeat(4097) }, f, true)), 'invalid_text');
  assert.equal(code(() => actParams('o', { action: 'type', text: 'x' }, f, false)), 'invalid_text');
  assert.deepEqual(actParams('o', { action: 'scroll', x: 10, y: 10, delta_y: 900 }, f, false),
    { snapshot_id: 'o', action: 'scroll', x: 10, y: 10, delta_y: 600 });
  assert.equal(code(() => actParams('o', { action: 'click', x: 800, y: 10 }, f, false)), 'invalid_point');
  assert.equal(code(() => actParams('o', { action: 'click', x: -1, y: 10 }, f, false)), 'invalid_point');
  assert.equal(code(() => actParams('o', { action: 'paste' }, f, false)), 'unsupported');
  assert.equal(code(() => actParams('o', {}, f, false)), 'invalid_action');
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

test('chooseApp on Windows: the exe name in any case, a packaged app\'s too, or the name the user sees, whole', () => {
  const apps = decodeApps({ apps: [
    { pid: 1, name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', regular: true,
      path: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad\\Notepad.exe' },
    { pid: 2, name: 'Visual Studio Code', app_id: 'code.exe', path: 'C:\\Code\\Code.exe', regular: true },
    { pid: 3, name: 'Visual Studio Code', app_id: 'code.exe', path: 'C:\\Code\\Code.exe', regular: false },
    { pid: 4, name: 'Form', app_id: 'form.exe', path: 'C:\\Form.exe', regular: true },
    { pid: 5, name: 'Form', app_id: 'form.exe', path: 'C:\\Form.exe', regular: true },
  ] });
  for (const [named, pid] of [['notepad.exe', 1], ['Notepad.exe', 1], ['记事本', 1], ['Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 1],
    ['Code.exe', 2], ['visual studio code', 2]] as const) assert.equal(chooseApp(apps, null, named, []).pid, pid, named);
  assert.equal(chooseApp(apps, 5, 'FORM.EXE', []).pid, 5);
  assert.equal(code(() => chooseApp(apps, null, 'form.exe', [])), 'target_ambiguous');
  for (const named of ['notepad', 'pad.exe', 'Notepad.ex', 'Microsoft.WindowsNotepad', '记事', 'code', 'Visual Studio', 'studio code']) {
    assert.equal(code(() => chooseApp(apps, null, named, [])), 'target_ambiguous', named);
  }
  // A windowless plain notepad.exe beside the packaged Notepad's window: either spelling finds the window.
  const background = [...apps, ...decodeApps({ apps: [{ pid: 6, name: 'notepad', app_id: 'notepad.exe', path: 'C:\\Windows\\notepad.exe' }] })];
  for (const named of ['notepad.exe', 'Notepad.exe']) assert.equal(chooseApp(background, null, named, []).pid, 1, named);
  assert.equal(chooseApp(background, 6, 'notepad.exe', []).pid, 6, 'by its pid');
});

test('lookalikes: windows of one app with the same title, an empty one, or one unreadable on either side; distinct titles are told apart', () => {
  const win = (windowId: number, pid: number, title: string | null, appId: string | null = 'com.apple.TextEdit'): RawWindow =>
    ({ windowId, pid, bounds: { x: 0, y: 0, width: 10, height: 10 }, title, appName: null, appId });
  const ids = (listed: RawWindow[], id: number) => lookalikes(listed, id).map((w) => w.windowId);
  assert.deepEqual(ids([win(1, 7, 'a.txt')], 1), [], 'the app\'s only window');
  assert.deepEqual(ids([win(1, 7, 'a.txt'), win(2, 7, 'b.txt'), win(3, 9, 'c.txt')], 1), [], 'titles that differ');
  assert.deepEqual(ids([win(1, 7, 'a.txt'), win(2, 8, 'a.txt'), win(3, 9, 'a.txt', 'com.other')], 1), [2]);
  assert.deepEqual(ids([win(1, 7, ''), win(2, 7, ''), win(3, 7, 'b.txt')], 1), [2], 'two untitled windows');
  assert.deepEqual(ids([win(1, 7, null), win(2, 8, null)], 1), [2], 'titles unreadable (no Screen Recording)');
  assert.deepEqual(ids([win(1, 7, 'a.txt'), win(2, 8, null)], 1), [2]);
  assert.deepEqual(ids([win(1, 7, null), win(2, 8, 'b.txt')], 1), [2]);
  assert.deepEqual(ids([win(1, 7, '', null), win(2, 7, '', null), win(3, 8, '', null)], 1), [2], 'no app id: by its process');
});

test('controlRefusal: a packaged app whose exe is a browser\'s needs the browser driver as the plain browser does; another packaged app does not', () => {
  const [packaged, plain, other] = decodeApps({ apps: [
    { pid: 1, name: 'Chrome', app_id: 'Google.ChromeStore_abc!App', path: 'C:\\Program Files\\WindowsApps\\Google.Chrome\\chrome.exe', regular: true },
    { pid: 2, name: 'Chrome', app_id: 'chrome.exe', path: 'C:\\Chrome\\chrome.exe', regular: true },
    { pid: 3, name: '记事本', app_id: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', path: 'C:\\Program Files\\WindowsApps\\Notepad\\Notepad.exe' },
  ] });
  const open = parseBlacklist({ mode: 'deny' });
  for (const app of [packaged!, plain!]) assert.equal(titleRefusal(app, 'news', open, [])?.code, 'browser_driver_required', app.appId);
  assert.equal(titleRefusal(other!, 'notes.txt', open, []), null);
});

const readState = (rules: BlacklistRules, ownPids: number[]): ControlReadState =>
  ({ purpose: 'control', rules, ownPids, readPlugin: true, screenOff: false, redact: true });
/** controlRefusal before a window is chosen, and for a window's title. */
const appRefusal = (app: RunningApp, rules: BlacklistRules, ownPids: number[]) => controlRefusal(app, undefined, false, readState(rules, ownPids));
const titleRefusal = (app: RunningApp, title: string | null, rules: BlacklistRules, ownPids: number[]) =>
  controlRefusal(app, title, false, readState(rules, ownPids));

test('appRefusal and titleRefusal in allow mode: an app allowed by its name is controlled unless a title rule excludes its window', () => {
  const app = (pid: number) => APPS.find((a) => a.pid === pid)!;
  const allowed = parseBlacklist({ mode: 'allow', title_patterns: ['bank'], allow: { app_names: [app(702).name] } });
  assert.equal(appRefusal(app(702), allowed, []), null);
  assert.equal(titleRefusal(app(702), 'notes.txt', allowed, []), null);
  assert.equal(titleRefusal(app(702), 'my bank.txt', allowed, [])?.message, '此窗口标题被排除');
  assert.equal(titleRefusal(app(702), null, allowed, [])?.code, 'blacklisted', 'an untitled window under a title rule');
  assert.equal(titleRefusal(app(702), null, parseBlacklist({ mode: 'allow', allow: { app_names: [app(702).name] } }), []), null);
  assert.equal(appRefusal(app(702), EMPTY_BLACKLIST, [])?.code, 'blacklisted');
});

test('observedTree: the tree redacted but whole, selected text only when asked and at most 512 characters, typed fields', () => {
  const tree = Array.from({ length: 40 }, (_, i) => `\t${i + 1} row ${'x'.repeat(20)}`).join('\n') + '\n41 mail a@b.com';
  const r = { tree, mode: 'diff', lines: 41, truncated: true, focused: '41', selected_text: 'y'.repeat(600), pointer: '2' };
  const seen = observedTree(r, true);
  assert.equal(seen.tree, tree.replace('a@b.com', '[已遮蔽:邮箱]'));
  assert.deepEqual({ ...seen, tree: null, selected_text: [...(seen.selected_text as string)].length },
    { tree: null, mode: 'diff', lines: 41, truncated: true, focused: '41', selected_text: 512, pointer: '2' });
  assert.equal(observedTree(r, false).selected_text, null);
  assert.deepEqual(observedTree({ tree: 3, mode: 'other', lines: -1, truncated: 'yes', focused: 5, pointer: null }, true),
    { tree: '', mode: 'full', lines: 0, truncated: false, focused: null, selected_text: null, pointer: null });
});
test('observedTree: a value\'s escaped line breaks are read as breaks too, and what either reading hides is hidden', () => {
  const line = '12 text field Notes, Value: 卡号\\n4111 1111 1111 1111\\ncurl -H x\\nBearer abcdef0123456789xyz\\npassword:\\nhunter22';
  assert.equal(observedTree({ tree: line }, true).tree,
    '12 text field Notes, Value: 卡号\\n[已遮蔽:银行卡]\\ncurl -H x\\nBearer [已遮蔽:密钥]\\npassword:[已遮蔽:密钥]');
});
test('observedTree: a private key block given line by line loses the text of each of its lines, a cut one to the tree\'s end', () => {
  const key = '[已遮蔽:私钥]';
  const tree = '1 AXStaticText "-----BEGIN RSA PRIVATE KEY-----"\n~\t2 AXStaticText "MIIEowIBAAKCAQEAx1y2z3KEYBODY"\n'
    + '3 AXStaticText "-----END RSA PRIVATE KEY-----"\n4 AXButton "OK"\n5 AXStaticText "-----BEGIN OPENSSH PRIVATE KEY-----"\n6 b3BlbnNzaC1rZXk';
  assert.equal(observedTree({ tree }, true).tree,
    `1 AXStaticText "${key}\n~\t2 ${key}\n3 ${key}"\n4 AXButton "OK"\n5 AXStaticText "${key}\n6 ${key}`);
});
test('observedTree: a PuTTY key file given line by line loses the text of each of its lines, to its Private-MAC line', () => {
  const key = '[已遮蔽:私钥]';
  const tree = '1 AXStaticText "PuTTY-User-Key-File-3: ssh-ed25519"\n2 AXStaticText "Encryption: none"\n'
    + '3 AXStaticText "Private-Lines: 1"\n4 AXStaticText "AAAAIGx0bXlzZWNyZXRrZXkxMjM0"\n5 AXStaticText "Private-MAC: 1b2c3d"\n6 AXButton "OK"';
  assert.equal(observedTree({ tree }, true).tree,
    `1 AXStaticText "${key}\n2 ${key}\n3 ${key}\n4 ${key}\n5 ${key}"\n6 AXButton "OK"`);
});
test('helperFailure: every control.act refusal but layout_changed has its own code, not the catch-all native_error', () => {
  const codes = ops.ops['control.act'].errors;
  assert.ok(codes.includes('elevated_window'));
  for (const c of codes.filter((c) => c !== 'layout_changed')) assert.notEqual(helperFailure(c).code, 'native_error', c);
  // Part of the text may have gone out, so the action may have run.
  assert.equal(helperFailure('layout_changed').code, 'native_error');
  assert.equal(helperFailure('own_shortcut').code, 'action_refused');
  assert.equal(helperFailure('wheel_route').code, 'action_refused');
  assert.equal(helperFailure('desktop_unavailable').code, 'secure_input');
  const elevated = helperFailure('elevated_window', 'the window runs elevated');
  assert.equal(elevated.code, 'action_refused');
  assert.equal(elevated.helperCode, 'elevated_window');
  // Until its own text is in a language, the card there says action_refused's.
  try {
    for (const lng of UI_LANGUAGES) {
      void i18n.changeLanguage(lng);
      const own = i18n.exists('appMain:controlError.elevatedWindow', { lng });
      assert.equal(elevated.shown(), tKey(own ? 'appMain:controlError.elevatedWindow' : 'appMain:controlError.actionRefused', { lng }), lng);
      assert.doesNotMatch(elevated.shown(), /elevatedWindow|controlError/, lng);
    }
  } finally {
    void i18n.changeLanguage('zh-Hans');
  }
});
test('controlTokenPath: sibling .token for Unix sockets and LocalAppData run dir for Windows named pipes', () => {
  assert.equal(controlTokenPath('/Users/me/run/computer-control.sock'), '/Users/me/run/computer-control.token');
  assert.equal(controlTokenPath('/tmp/agentic-complex-501-abcd/computer-control.sock'), '/tmp/agentic-complex-501-abcd/computer-control.token');
  assert.equal(controlTokenPath('/tmp/cc/control'), '/tmp/cc/control.token');
  assert.equal(
    controlTokenPath('\\\\.\\pipe\\agentic-complex-0123456789abcdef-computer-control', 'C:\\Users\\me\\AppData\\Local\\'),
    'C:\\Users\\me\\AppData\\Local\\Agentic Complex\\run\\agentic-complex-0123456789abcdef-computer-control.token',
  );
  assert.equal(
    controlTokenPath('\\\\.\\PIPE\\cc-test', 'C:\\Users\\me\\AppData\\Local'),
    'C:\\Users\\me\\AppData\\Local\\Agentic Complex\\run\\cc-test.token',
  );
});

test("the card shows the user's words, not the agent's argument names or orders, for a refusal written for the agent", () => {
  try {
    for (const lng of UI_LANGUAGES) {
      void i18n.changeLanguage(lng);
      const failed = tKey('appMain:control.failed', { lng });
      for (const e of [new ControlError('invalid_scroll', 'deltaInteger'), new ControlError('invalid_target', 'positiveInteger', { key: 'pid' }),
        new ControlError('action_refused', 'selectUnsupported')]) {
        assert.equal(e.shown(), failed, `${lng} ${e.message}`);
      }
      const stopped = new ControlError('stopped', 'userStopped');
      assert.equal(stopped.shown(), tKey('appMain:controlError.actionStopped', { lng }), lng);
      // The agent still reads its own words.
      assert.equal(stopped.message, tKey('appMain:controlError.userStopped', { lng: 'zh-Hans' }));
      assert.equal(new ControlError('stale_snapshot', 'observationStale').shown(), tKey('appMain:controlError.observationStale', { lng }), lng);
    }
  } finally {
    void i18n.changeLanguage('zh-Hans');
  }
});
