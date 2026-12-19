// src/common/computer-control.ts: snapshots, what the plug-ins allow and the control host's request checks, one test per rule.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import spec from '../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { type BlacklistRules, EMPTY_BLACKLIST, parseBlacklist } from '../src/common/attention.ts';
import {
  ACTIONS, actParams, chooseApp, computerUseState, ControlError, type ControlReadState, controlRefusal, controlScreen, ControlSnapshots,
  type ControlTarget, controlTokenPath, decodeApps, decodeRequest, errorResponse, helperFailure, initialActivity, observedElements, observedTree, okResponse,
  requestedInteger, type RunningApp, sameFrame, KEYS, MODIFIERS, POINT_ACTIONS, sameTarget, scrollDelta, SNAPSHOT, validSession,
} from '../src/common/computer-control.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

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

test('sameTarget compares window identity; sameFrame compares geometry', () => {
  assert.ok(sameTarget(T, { ...T, frame: { ...T.frame } }));
  assert.ok(sameTarget(T, { ...T, frame: { ...T.frame, x: 1 } }));
  assert.ok(!sameTarget(T, { ...T, launchedAt: 1001 }));
  assert.ok(sameTarget(null, null));
  assert.ok(!sameTarget(T, null));
  assert.ok(sameFrame(T, { ...T, frame: { ...T.frame } }));
  assert.ok(!sameFrame(T, { ...T, frame: { ...T.frame, x: 1 } }));
});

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

test('at most 16 snapshots are kept, the oldest dropped first', () => {
  const c = new ControlSnapshots();
  for (let i = 0; i < 17; i += 1) c.add('s1', T, NOW + i * 0.1, `o-${i}`);
  assert.equal(code(() => c.validate('o-0', 's1', T, NOW + 2)), 'stale_snapshot');
  assert.equal(code(() => c.validate('o-16', 's1', T, NOW + 2)), 'none');
});

test('requests: decoded fields, session ids up to 128 bytes; a wait for permission is not read', () => {
  assert.equal(decodeRequest([1]), null);
  assert.deepEqual(decodeRequest({ id: 'a', method: 'desktop_observe', session_id: 's', params: { pid: 1 }, wait_for_permission: true }),
    { id: 'a', method: 'desktop_observe', sessionId: 's', params: { pid: 1 } });
  assert.ok(validSession('s'.repeat(128)));
  assert.ok(!validSession('s'.repeat(129)));
  assert.ok(!validSession('é'.repeat(65)));
  assert.ok(!validSession(''));
});

test('answers: retryable only where given', () => {
  assert.deepEqual(okResponse('a', { x: 1 }), { id: 'a', result: { x: 1 } });
  assert.deepEqual(errorResponse(undefined, 'c', 'm'), { id: null, error: { code: 'c', message: 'm' } });
  assert.deepEqual(errorResponse('a', 'c', 'm', false), { id: 'a', error: { code: 'c', message: 'm', retryable: false } });
});

test('requestedInteger: a whole positive number in range; booleans and fractions are invalid_target', () => {
  assert.equal(requestedInteger({}, 'pid', 10), null);
  assert.equal(requestedInteger({ pid: 7 }, 'pid', 10), 7);
  for (const bad of [0, -1, 1.5, 11, true, '7', Number.NaN]) assert.equal(code(() => requestedInteger({ pid: bad }, 'pid', 10)), 'invalid_target');
});

test('scroll delta: integer, at most 10000, clamped to 600', () => {
  assert.equal(scrollDelta(-9000), -600);
  assert.equal(scrollDelta(120), 120);
  for (const bad of [1.5, 10001, true, null]) assert.equal(code(() => scrollDelta(bad)), 'invalid_scroll');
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

test('the actions, keys and modifiers are control.act\'s in ops.json; the coordinate actions are the ones with x and y', () => {
  const act = spec.ops['control.act'];
  const choices = (kind: string) => /enum\(([^)]*)\)/.exec(kind)![1].split('|');
  assert.deepEqual([...ACTIONS].sort(), choices(act.params.action).sort());
  assert.deepEqual([...KEYS].sort(), choices(act.params_optional.key).sort());
  assert.deepEqual([...MODIFIERS].sort(), choices(act.params_optional.modifiers).sort());
  assert.deepEqual([...POINT_ACTIONS].sort(), ['click', 'double_click', 'drag', 'right_click', 'scroll']);
});

test('actParams: key, right_click, double_click, drag, select and insert_text', () => {
  const f = T.frame;
  const act = (params: Record<string, unknown>, known = true) => actParams('o', params, f, known);
  assert.deepEqual(act({ action: 'key', key: 's', modifiers: ['cmd', 'shift'] }, false),
    { snapshot_id: 'o', action: 'key', key: 's', modifiers: ['cmd', 'shift'] });
  assert.deepEqual(act({ action: 'key', key: 'return', element_id: 'e1' }),
    { snapshot_id: 'o', action: 'key', key: 'return', modifiers: [], element_id: 'e1' });
  assert.equal(code(() => act({ action: 'key', key: 'return', element_id: 'e9' }, false)), 'element_required');
  for (const bad of [{}, { key: 'F4' }, { key: 'enter' }, { key: 'a', modifiers: ['win'] }, { key: 'a', modifiers: ['cmd', 'cmd'] },
    { key: 'a', modifiers: 'cmd' }, { key: 'a', modifiers: [1] }]) {
    assert.equal(code(() => act({ action: 'key', ...bad })), 'invalid_key', JSON.stringify(bad));
  }
  for (const action of ['right_click', 'double_click']) {
    assert.deepEqual(act({ action, x: 10, y: 20 }, false), { snapshot_id: 'o', action, x: 10, y: 20 });
    assert.equal(code(() => act({ action, x: 10, y: 600 }, false)), 'invalid_point');
  }
  assert.deepEqual(act({ action: 'drag', x: 10, y: 20, to_x: 300, to_y: 40 }, false),
    { snapshot_id: 'o', action: 'drag', x: 10, y: 20, to_x: 300, to_y: 40 });
  assert.equal(code(() => act({ action: 'drag', x: 10, y: 20, to_x: 800, to_y: 40 }, false)), 'invalid_point');
  assert.equal(code(() => act({ action: 'drag', x: 10, y: 20 }, false)), 'invalid_point');
  assert.deepEqual(act({ action: 'select', element_id: 'e1', text: 'milk' }), { snapshot_id: 'o', action: 'select', element_id: 'e1', text: 'milk' });
  assert.deepEqual(act({ action: 'select', element_id: 'e1', start: 0, length: 4 }),
    { snapshot_id: 'o', action: 'select', element_id: 'e1', start: 0, length: 4 });
  assert.equal(code(() => act({ action: 'select', element_id: 'e9', text: 'milk' }, false)), 'element_required');
  for (const bad of [{}, { text: '' }, { text: 'milk', start: 0, length: 4 }, { start: 0 }, { start: -1, length: 2 }, { start: 0, length: 1.5 },
    { start: '0', length: 1 }]) {
    assert.equal(code(() => act({ action: 'select', element_id: 'e1', ...bad })), 'invalid_range', JSON.stringify(bad));
  }
  assert.deepEqual(act({ action: 'insert_text', text: 'bread' }, false), { snapshot_id: 'o', action: 'insert_text', text: 'bread' });
  assert.deepEqual(act({ action: 'insert_text', text: 'bread', element_id: 'e1' }),
    { snapshot_id: 'o', action: 'insert_text', text: 'bread', element_id: 'e1' });
  assert.equal(code(() => act({ action: 'insert_text', text: 'bread', element_id: 'e9' }, false)), 'element_required');
  for (const text of ['', 'é'.repeat(2049), 7]) assert.equal(code(() => act({ action: 'insert_text', text })), 'invalid_text');
});

test('helper failures map to the control error codes; unknown ones are native_error', () => {
  assert.equal(helperFailure('permission_denied').code, 'ax_permission_required');
  assert.equal(helperFailure('element_gone').code, 'element_required');
  assert.equal(helperFailure('too_large').code, 'image_too_large');
  assert.equal(helperFailure('foreground_required').code, 'foreground_required');
  assert.equal(helperFailure('secure_element').code, 'secure_element');
  assert.equal(helperFailure('secure_input').code, 'secure_input');
  assert.equal(helperFailure('invalid_key').code, 'invalid_key');
  assert.equal(helperFailure('invalid_range').code, 'invalid_range');
  assert.equal(helperFailure('helper_exited').code, 'native_error');
  assert.equal(helperFailure('helper_timeout').code, 'native_error');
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

const readState = (rules: BlacklistRules, ownPids: number[], over: Partial<ControlReadState> = {}): ControlReadState =>
  ({ purpose: 'control', rules, ownPids, readPlugin: true, screenOff: false, redact: true, ...over });
/** controlRefusal before a window is chosen, and for a window's title. */
const appRefusal = (app: RunningApp, rules: BlacklistRules, ownPids: number[]) => controlRefusal(app, undefined, false, readState(rules, ownPids));
const titleRefusal = (app: RunningApp, title: string | null, rules: BlacklistRules, ownPids: number[]) =>
  controlRefusal(app, title, false, readState(rules, ownPids));

test('controlRefusal: the plug-ins off, secure input and a locked screen, with or without a window chosen', () => {
  const app = APPS.find((a) => a.pid === 702)!;
  for (const title of [undefined, 'notes.txt']) {
    assert.equal(controlRefusal(app, title, false, readState(NO_RULES, [], { readPlugin: false }))?.message,
      '「屏幕识读」与「电脑操作」均未开启：请在「功能」页开启其中至少一项');
    assert.equal(controlRefusal(app, title, true, readState(NO_RULES, []))?.code, 'secure_input');
    assert.equal(controlRefusal(app, title, false, readState(NO_RULES, [], { screenOff: true }))?.code, 'screen_locked');
    assert.equal(controlRefusal(app, title, false, readState(NO_RULES, [])), null);
  }
  assert.deepEqual(controlScreen({ ok: true, result: { locked: true, secure_input: false } }), { secureInput: false, locked: true });
  assert.deepEqual(controlScreen({ ok: false, error: { code: 'timeout' } }), { secureInput: true, locked: false });
});

test('appRefusal and titleRefusal: browsers, the blacklisted app and the blacklisted or unreadable window title', () => {
  const app = (pid: number) => APPS.find((a) => a.pid === pid)!;
  assert.equal(appRefusal(app(702), parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }), [])?.message, '此应用已被排除');
  assert.equal(appRefusal(app(900), NO_RULES, [])?.code, 'browser_driver_required');
  for (const appId of ['com.vivaldi.Vivaldi', 'com.operasoftware.Opera', 'org.chromium.Chromium', 'vivaldi.exe']) {
    assert.equal(appRefusal({ ...app(702), name: 'Browser', appId }, NO_RULES, [])?.code, 'browser_driver_required', appId);
  }
  assert.equal(appRefusal(app(702), NO_RULES, []), null);
  assert.equal(appRefusal(app(702), parseBlacklist({ mode: 'deny', bundle_ids: ['com.apple.TextEdit'] }), [])?.code, 'blacklisted');
  assert.equal(appRefusal(app(702), parseBlacklist({ mode: 'deny', app_names: ['textedit'] }), [])?.code, 'blacklisted');
  assert.equal(appRefusal(app(50), NO_RULES, [])?.code, 'blacklisted');
  const titles = parseBlacklist({ mode: 'deny', title_patterns: ['bank'] });
  assert.equal(titleRefusal(app(702), 'notes.txt', titles, []), null);
  assert.equal(titleRefusal(app(702), 'my bank.txt', titles, [])?.message, '此窗口标题被排除');
  assert.equal(titleRefusal(app(702), null, titles, [])?.code, 'blacklisted');
  assert.equal(titleRefusal(app(702), null, parseBlacklist({ mode: 'deny', app_names: ['notes'] }), []), null);
});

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

test('observedElements: id, role, state, place and only AXPress', () => {
  const raw = [{ element_id: '3', role: 'AXTextField', native_role: 'AXTextField', enabled: true,
    bounds: { x: 1, y: 2, width: 3, height: 4 }, actions: ['AXPress', 'AXShowMenu'] }, { role: 'AXGroup' }, { element_id: '4', role: 'AXRow' }];
  assert.deepEqual(observedElements(raw), [{ element_id: '3', role: 'AXTextField', enabled: true,
    bounds: { x: 1, y: 2, width: 3, height: 4 }, actions: ['AXPress'] }, { element_id: '4', role: 'AXRow', enabled: true, actions: [] }]);
});

test('observedTree: a redaction that runs to the end of its line leaves the next lines and their numbers', () => {
  const tree = '3 text field, Value: password="abc\n~\t4 button Send\n\t… 4 more';
  assert.equal(observedTree({ tree }, true).tree, '3 text field, Value: password=[已遮蔽]\n~\t4 button Send\n\t… 4 more');
});

test('observedTree: the tree redacted but whole, selected text only when asked and at most 512 characters, typed fields', () => {
  const tree = Array.from({ length: 40 }, (_, i) => `\t${i + 1} row ${'x'.repeat(20)}`).join('\n') + '\n41 mail a@b.com';
  const r = { tree, mode: 'diff', lines: 41, truncated: true, focused: '41', selected_text: 'y'.repeat(600), pointer: '2' };
  const seen = observedTree(r, true);
  assert.equal(seen.tree, tree.replace('a@b.com', '[邮箱已遮蔽]'));
  assert.deepEqual({ ...seen, tree: null, selected_text: [...(seen.selected_text as string)].length },
    { tree: null, mode: 'diff', lines: 41, truncated: true, focused: '41', selected_text: 512, pointer: '2' });
  assert.equal(observedTree(r, false).selected_text, null);
  assert.deepEqual(observedTree({ tree: 3, mode: 'other', lines: -1, truncated: 'yes', focused: 5, pointer: null }, true),
    { tree: '', mode: 'full', lines: 0, truncated: false, focused: null, selected_text: null, pointer: null });
});

test('computerUseState: the scopes the plug-ins give and whether a session is at work', () => {
  const s = { ...initialActivity(), phase: 'executing' as const };
  assert.deepEqual(computerUseState(s, { read: true, act: true }), { granted: ['observation', 'text', 'image', 'control'], active: true });
  assert.deepEqual(computerUseState(s, { read: true, act: false }), { granted: ['observation', 'text', 'image'], active: true });
  assert.deepEqual(computerUseState({ ...s, phase: 'paused' }, { read: false, act: false }), { granted: [], active: false });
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
