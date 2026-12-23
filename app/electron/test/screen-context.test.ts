import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';
import { type CaptureWindow } from '../src/common/capture-rules.ts';
import { axObservation, captureTargetChange, contextImageBody, type ContextPolicy, contextPolicy, contextTextBodies,
  decideSelection, lookRefusal, type Observation, revokedKinds } from '../src/common/screen-context.ts';

// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

const win = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});
const cw = (over: Partial<AttentionWindow> = {}, incognito: boolean | null = false, secureInput = false): CaptureWindow =>
  ({ window: win(over), incognito, secureInput });
const rules = parseBlacklist({ mode: 'deny', incognito: true, bundle_ids: ['com.secret'], app_names: ['Vault'], domains: ['bank.com'], title_patterns: ['^Private'] });
const policy = (over: Partial<ContextPolicy> = {}) => ({ ...contextPolicy({}), ...over });

const observation = (text = 'hello', roles: string[] = ['AXStaticText']): Observation => ({
  snapshotId: 's1', text, nodes: roles.map((role, id) => ({ id, parent: -1, role })),
  coverage: { status: 'complete', scope: 'visible_window', reasons: [], captured_nodes: roles.length, captured_chars: text.length },
});

// ---- Consent

test('ContextCapturer.configure: narrowing revokes window_text and screenshots', () => {
  assert.deepEqual(revokedKinds(policy({ allowText: true }), policy()), ['window_text']);
  assert.deepEqual(revokedKinds(policy({ allowText: true, level: 'window' }), policy({ allowText: true, level: 'focused' })), ['window_text']);
  assert.deepEqual(revokedKinds(policy({ allowText: true, level: 'focused' }), policy({ allowText: true, level: 'status' })), ['window_text']);
  assert.deepEqual(revokedKinds(policy({ allowText: true, level: 'status' }), policy()), []);
  assert.deepEqual(revokedKinds(policy({ allowImages: true }), policy()), ['screenshots']);
  assert.deepEqual(revokedKinds(policy({ allowBackgroundImages: true }), policy()), ['background_screenshots']);
  assert.deepEqual(revokedKinds(policy(), policy({ allowText: true, allowImages: true, allowBackgroundImages: true })), []);
});

// ---- Windows

test('captureTargetChange: gone, now blocked, incognito changed, another page', () => {
  const pinned = cw();
  assert.equal(captureTargetChange(pinned, cw(), NO_RULES, []), null);
  assert.equal(captureTargetChange(pinned, null, NO_RULES, []), 'window_gone');
  assert.equal(captureTargetChange(pinned, cw({ windowId: 641 }), NO_RULES, []), 'window_gone');
  assert.equal(captureTargetChange(pinned, cw({ pid: 703 }), NO_RULES, []), 'window_gone');
  assert.equal(captureTargetChange(pinned, cw({ title: 'Private notes' }), rules, []), 'permission_denied');
  assert.equal(captureTargetChange(pinned, cw({}, false, true), NO_RULES, []), 'permission_denied');
  assert.equal(captureTargetChange(cw({}, true), cw({}, false), NO_RULES, []), 'permission_denied');
  assert.equal(captureTargetChange(pinned, cw({ urlHost: 'other.com' }), NO_RULES, []), 'capture_failed');
});

test('lookRefusal: a packaged Windows browser is refused as for its picture; another packaged app is read by its controls', () => {
  const look = (bundleId: string) => lookRefusal(cw({ bundleId }, null), { rules, ownPids: [], axTrusted: true, allowImages: true,
    readPlugin: true, screenOff: false });
  for (const id of ['Mozilla.Firefox_n80bbvh6b1yt2!App', 'Mozilla.MozillaFirefox_gmpnhwe7bv608!App', 'TheBrowserCompany.Arc_ttt1ap7aakyb4!Arc',
    'DuckDuckGo.DesktopBrowser_ya2fgkz3nks94!App']) assert.equal(look(id), 'browser_unknown', id);
  for (const id of ['Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'Mozilla.Thunderbird_abc!App']) assert.equal(look(id), null, id);
});

// ---- Observations

test('axObservation: password nodes and what hangs under them are left out; the text and node texts are redacted when redact_sensitive is on', () => {
  const node = (id: number, parent: number, role: string, over: { label?: string; value?: string } = {}) => ({ id, parent, role, native_role: role, ...over });
  const windowText = {
    snapshot_id: 'snap-1', matched: true, text: 'write to a@b.com',
    nodes: [node(0, -1, 'AXWindow'), node(1, 0, 'AXStaticText', { value: 'write to a@b.com' }), node(2, 0, 'AXTextField', { label: 'Password' }),
      node(3, 2, 'AXStaticText', { value: 'hunter2' }), node(4, 0, 'AXSecureTextField', { value: 'x' }),
      node(5, 0, 'AXStaticText', { label: 'Password hint', value: 'Use 8+ chars' })],
    coverage: { status: 'truncated' as const, scope: 'visible_window', reasons: [], captured_nodes: 6, captured_chars: 31 },
  };
  for (const [redact, text] of [[true, 'write to [已遮蔽:邮箱]'], [false, 'write to a@b.com']] as const) {
    const o = axObservation(windowText, redact).observation;
    assert.deepEqual([o.text, o.nodes[1]!.value, o.nodes.map((n) => n.id)], [text, text, [0, 1, 5]]);
  }
});

// ---- Bodies

test('contextTextBodies and contextImageBody: nothing of a blocked window is sent (blacklist, incognito, browser unknown, secure input, our own pid)', () => {
  const blocked: [CaptureWindow, number[]][] = [[cw({ bundleId: 'com.secret' }), []], [cw({ app: 'vault' }), []],
    [cw({ urlHost: 'www.bank.com' }), []], [cw({ title: 'Private chat' }), []], [cw({}, true), []], [cw({}, null), []],
    [cw({}, false, true), []], [cw(), [702]], [cw({ bundleId: 'local.agenticcomplex.companion' }), []], [cw({ windowId: null }), []]];
  for (const [w, own] of blocked) {
    assert.equal(contextTextBodies(w, 'ax', null, observation(), true, rules, own), null, JSON.stringify(w));
    assert.equal(contextImageBody(w, 'r1', 'AAAA', rules, own), null, JSON.stringify(w));
  }
  assert.ok(contextTextBodies(cw(), 'ax', null, observation(), true, rules, []));
  assert.ok(contextImageBody(cw(), 'r1', 'AAAA', rules, []));
});

// ---- Selection

test('decideSelection: the clipboard is read only without a selection and while the front window is still allowed; concealed items are not used', async () => {
  const text = ['public.utf8-plain-text'];
  for (const [selected, blocked, types, decision, clipboardRead] of [
    [{ text: 'sel' }, null, text, { kind: 'read', read: { source: 'selection', text: 'sel', truncated: false } }, false],
    [{ text: '  ' }, null, text, { kind: 'read', read: { source: 'clipboard', text: 'clip', truncated: false } }, true],
    [{ text: null }, null, [...text, 'org.nspasteboard.ConcealedType'], { kind: 'empty' }, true],
    [null, null, ['org.nspasteboard.TransientType'], { kind: 'empty' }, true],
    [null, 'secure_input', text, { kind: 'refused', message: '当前处于安全输入状态，未读取内容' }, false],
    [{ text: 'sel' }, 'incognito', text, { kind: 'refused', message: '当前为无痕浏览器窗口，未读取内容' }, false],
    [{ text: null, refused: true }, null, text, { kind: 'refused', message: '当前处于安全输入状态，未读取内容' }, false],
  ] as const) {
    let read = false;
    const answer = await decideSelection(null, async () => selected, async () => blocked, async () => { read = true; return { types: [...types], text: 'clip' }; });
    assert.deepEqual([answer, read], [decision, clipboardRead]);
  }
});
