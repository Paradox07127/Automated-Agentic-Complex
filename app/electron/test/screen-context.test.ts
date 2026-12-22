import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';
import { type CaptureWindow } from '../src/common/capture-rules.ts';
import { axObservation, captureTargetChange, contextImageBody, type ContextPolicy, contextPolicy, contextTextBodies,
  decideSelection, lookRefusal, type Observation, ocrObservation, revokedKinds } from '../src/common/screen-context.ts';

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
  snapshotId: 's1', text, nodes: roles.map((role, id) => ({ id, parent: -1, role, label: null, value: null, selection: null, bounds: null })),
  coverage: { status: 'complete', scope: 'visible_window', reasons: [], capturedNodes: roles.length, capturedChars: text.length },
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
  const look = (bundleId: string) => lookRefusal(cw({ bundleId }, null), { rules, ownPids: [], axTrusted: true, allowImages: true, paused: false,
    readPlugin: true, screenOff: false });
  for (const id of ['Mozilla.Firefox_n80bbvh6b1yt2!App', 'Mozilla.MozillaFirefox_gmpnhwe7bv608!App', 'TheBrowserCompany.Arc_ttt1ap7aakyb4!Arc',
    'DuckDuckGo.DesktopBrowser_ya2fgkz3nks94!App']) assert.equal(look(id), 'browser_unknown', id);
  for (const id of ['Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'Mozilla.Thunderbird_abc!App']) assert.equal(look(id), null, id);
});

// ---- Observations

/** `ax.window_text` with `ax_node`s and `coverage`. */
const windowText = {
  snapshot_id: 'snap-1', matched: true, text: '标签: Mail\n可见文字: write to a@b.com',
  nodes: [
    { id: 0, parent: -1, role: 'AXWindow', native_role: 'AXWindow', label: 'Mail', bounds: { x: 0, y: 25, width: 800, height: 600 } },
    { id: 1, parent: 0, role: 'AXStaticText', native_role: 'AXStaticText', value: 'write to a@b.com', bounds: { x: 10, y: 40, width: 200, height: 20 } },
    { id: 2, parent: 0, role: 'AXTextField', native_role: 'AXTextField', label: 'Password' },
    { id: 3, parent: 2, role: 'AXStaticText', native_role: 'AXStaticText', value: 'hunter2' },
    { id: 4, parent: 0, role: 'AXSecureTextField', native_role: 'AXSecureTextField', value: 'x' },
    { id: 5, parent: 0, role: 'AXStaticText', native_role: 'AXStaticText', label: 'Password hint', value: 'Use 8+ chars' },
  ],
  coverage: { status: 'truncated', scope: 'visible_window', reasons: ['ax_time_slice'], captured_nodes: 6, captured_chars: 31 },
};

test('axObservation: the text and node texts are redacted when redact_sensitive is on', () => {
  const on = axObservation(windowText, true).observation;
  assert.equal(on.text, '标签: Mail\n可见文字: write to [已遮蔽:邮箱]');
  assert.equal(on.nodes[1]?.value, 'write to [已遮蔽:邮箱]');
  const off = axObservation(windowText, false).observation;
  assert.equal(off.text, windowText.text);
  assert.equal(off.nodes[1]?.value, 'write to a@b.com');
});

test('axObservation: password nodes and what hangs under them are left out, while static labels stay', () => {
  const o = axObservation(windowText, false).observation;
  assert.deepEqual(o.nodes.map((n) => n.id), [0, 1, 5]);
  assert.equal(o.coverage.capturedNodes, 3);
});

test('ocrObservation: the text and each line redacted when redact_sensitive is on, chars counted after', () => {
  const result = { text: 'mail a@b.com', lines: [{ text: 'mail a@b.com', bounds: { x: 0, y: 0, width: 1, height: 0.5 } }] };
  const on = ocrObservation(result, 'ocr-1', true);
  assert.equal(on.nodes[0]?.value, 'mail [已遮蔽:邮箱]');
  assert.equal(on.text, 'mail [已遮蔽:邮箱]');
  assert.equal(on.coverage.capturedChars, [...'mail [已遮蔽:邮箱]'].length);
  const built = contextTextBodies(cw(), on.text, 'ocr', 'r1', on, true, NO_RULES, []);
  assert.ok(built && !JSON.stringify(built.bodies).includes('a@b.com'));
  assert.equal(ocrObservation(result, 'ocr-1', false).nodes[0]?.value, 'mail a@b.com');
});

// ---- Bodies

test('contextTextBodies: nothing of a blocked window is sent (blacklist, incognito, browser unknown, secure input, our own pid)', () => {
  const send = (w: CaptureWindow, own: number[] = []) => contextTextBodies(w, 't', 'ax', null, observation(), true, rules, own);
  assert.equal(send(cw({ bundleId: 'com.secret' })), null);
  assert.equal(send(cw({ app: 'vault' })), null);
  assert.equal(send(cw({ urlHost: 'www.bank.com' })), null);
  assert.equal(send(cw({ title: 'Private chat' })), null);
  assert.equal(send(cw({}, true)), null);
  assert.equal(send(cw({}, null)), null);
  assert.equal(send(cw({}, false, true)), null);
  assert.equal(send(cw(), [702]), null);
  assert.equal(send(cw({ bundleId: 'local.agenticcomplex.companion' })), null);
  assert.equal(send(cw({ windowId: null })), null);
  assert.ok(send(cw()));
  assert.equal(contextImageBody(cw({ bundleId: 'com.secret' }), 'r1', 'AAAA', rules, []), null);
});

// ---- Selection

const pass = async () => null;

test('decideSelection: the selection, else the clipboard, cut to the limit; concealed items are not read', async () => {
  const none = async () => null;
  assert.deepEqual(await decideSelection(false, null, async () => 'abcdef', pass, none, 4),
    { kind: 'read', read: { source: 'selection', text: 'abcd', truncated: true } });
  let clipboardRead = false;
  await decideSelection(false, null, async () => 'sel', pass, async () => { clipboardRead = true; return null; }, 10);
  assert.equal(clipboardRead, false, 'the clipboard is read only without a selection');
  assert.deepEqual(await decideSelection(false, null, async () => '  ', pass, async () => ({ types: ['public.utf8-plain-text'], text: 'clip' }), 10),
    { kind: 'read', read: { source: 'clipboard', text: 'clip', truncated: false } });
  assert.deepEqual(await decideSelection(false, null, none, pass, async () => ({ types: ['public.utf8-plain-text', 'org.nspasteboard.ConcealedType'], text: 'pw' }), 10),
    { kind: 'empty' });
  assert.deepEqual(await decideSelection(false, null, none, pass, async () => ({ types: ['org.nspasteboard.TransientType'], text: 'otp' }), 10),
    { kind: 'empty' });
  assert.deepEqual(await decideSelection(false, null, none, pass, none, 10), { kind: 'empty' });
});

test('decideSelection: a block found after the selection read refuses before the clipboard', async () => {
  let clipboardRead = false;
  const clip = async () => { clipboardRead = true; return { types: ['public.utf8-plain-text'], text: 'y' }; };
  assert.deepEqual(await decideSelection(false, null, async () => null, async () => 'secure_input', clip, 10),
    { kind: 'refused', message: '当前处于安全输入状态，未读取内容' });
  assert.deepEqual(await decideSelection(false, null, async () => 'sel', async () => 'incognito', clip, 10),
    { kind: 'refused', message: '当前为无痕浏览器窗口，未读取内容' });
  assert.equal(clipboardRead, false);
});
