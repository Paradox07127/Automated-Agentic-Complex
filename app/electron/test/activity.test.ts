// The activity rules (src/common/activity.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActivityCoalescer, type ActivityElement, type ActivityEvent, type ActivityPolicy, captureWindow, filterEvent } from '../src/common/activity.ts';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';

const field = (over: Partial<ActivityElement> = {}): ActivityElement => ({
  key: 'f1', pid: 702, app: 'TextEdit', bundleId: 'com.apple.TextEdit', role: 'AXTextArea', subrole: null, label: 'Body',
  valueLength: 10, windowTitle: 'notes.txt', doc: '/Users/u/notes.txt', selectedText: null, value: null, ...over,
});

const event = (over: Partial<ActivityEvent> = {}): ActivityEvent => ({
  ts: 100, kind: 'value', app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', urlHost: null,
  doc: '/Users/u/notes.txt', role: 'AXTextArea', subrole: null, label: 'Body', value: 'hello', valueLen: 5, shrink: 1, edits: 3, ...over,
});

const front = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});

const ALL: ActivityPolicy = { allowTypedText: true, senseCounts: true, redact: false };
const open = (e: ActivityEvent) => captureWindow(e, front(), false, false);

// ---- ActivityCoalescer

test('value: a field emptied in one change (sent on Return) ends the run at its last edit, so the typed text is kept', () => {
  const c = new ActivityCoalescer();
  c.focus(field({ valueLength: 0, value: '' }), 0);
  c.valueChanged(field({ valueLength: 4, value: 'hell' }), 0.2);
  c.valueChanged(field({ valueLength: 5, value: 'hello' }), 0.4);
  c.window(field({ windowTitle: 'sent' }), 0.5);
  c.valueChanged(field({ valueLength: 0, value: '' }), 0.6);
  const out = c.tick(5);
  assert.deepEqual(out.map((e) => [e.kind, e.ts, e.value, e.shrink, e.edits]),
    [['focus', 0, null, null, null], ['value', 0.4, 'hello', 0, 2], ['window', 0.5, null, null, null], ['value', 5, '', 5, 1]]);
  // Backspacing the last character away stays one run.
  c.valueChanged(field({ valueLength: 1, value: 'h' }), 6);
  c.valueChanged(field({ valueLength: 0, value: '' }), 6.2);
  assert.deepEqual(c.tick(9).filter((e) => e.kind === 'value').map((e) => [e.value, e.edits]), [['', 2]]);
});

test('selection: sent after 0.8 s quiet with its text and length; empty and repeated selections are not', () => {
  const c = new ActivityCoalescer();
  c.selectionChanged(field({ selectedText: 'h' }), 0);
  c.selectionChanged(field({ selectedText: 'héllo 😀' }), 0.5);
  assert.deepEqual(c.tick(1), []);
  const [sel] = c.tick(1.3);
  assert.deepEqual([sel!.kind, sel!.value, sel!.valueLen, sel!.ts], ['selection', 'héllo 😀', 7, 1.3]);
  c.selectionChanged(field({ selectedText: 'héllo 😀' }), 2);
  c.selectionChanged(field({ selectedText: null }), 4);
  assert.deepEqual(c.tick(3), []);
  assert.deepEqual(c.tick(5), []);
});

// ---- Blocking

const window = (over: Partial<AttentionWindow> = {}, incognito: boolean | null = false, secureInput = false) => ({ window: front(over), incognito, secureInput });
// Deny mode with no rules: every window but our own is read.
const NO_RULES = parseBlacklist({ mode: 'deny' });

test('captureWindow trusts the front sample only for the same pid and title', () => {
  const tab = front({ app: 'Safari', bundleId: 'com.apple.Safari', title: 'Inbox', urlHost: 'mail.example.com' });
  const safari = { app: 'Safari', bundleId: 'com.apple.Safari' };
  const same = captureWindow(event({ ...safari, window: 'Inbox' }), tab, false, true);
  assert.deepEqual([same.window.urlHost, same.window.title, same.incognito, same.secureInput], ['mail.example.com', 'Inbox', false, true]);
  const untitled = captureWindow(event({ ...safari, window: null }), tab, true, false);
  assert.deepEqual([untitled.window.title, untitled.window.urlHost, untitled.incognito], ['Inbox', 'mail.example.com', true]);
  const other = captureWindow(event({ ...safari, window: 'Bank' }), tab, false, false);
  assert.deepEqual([other.window.title, other.window.urlHost, other.incognito], ['Bank', null, null]);
  const app = captureWindow(event({ pid: 9, window: 'x' }), tab, null, false);
  assert.deepEqual([app.window.urlHost, app.incognito], [null, false]);
  assert.equal(captureWindow(event(), null, null, false).incognito, false);
});

test('captureWindow: a Windows packaged app without a matching front sample is not known to be non-private', () => {
  const e = event({ app: 'Browser', bundleId: 'Vendor.Browser_abc123!App', pid: 9, window: 'x' });
  assert.equal(captureWindow(e, front(), false, false).incognito, null);
});

test('filter: an incognito or unknown browser window keeps only ts, kind, app, bundle and pid', () => {
  const only = { ts: 100, kind: 'value', app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, window: null, urlHost: null, doc: null,
    role: null, subrole: null, label: null, value: null, valueLen: null, shrink: null, edits: null };
  const rules = parseBlacklist({ mode: 'deny', incognito: true });
  assert.deepEqual(filterEvent(event(), window({}, true), rules, [], ALL), only);
  assert.deepEqual(filterEvent(event(), window({}, null), NO_RULES, [], ALL), only);
});

test('filter: secure input clears the value and counts', () => {
  const out = filterEvent(event(), window({}, false, true), NO_RULES, [], ALL)!;
  assert.deepEqual([out.value, out.valueLen, out.shrink, out.edits, out.label], [null, null, null, null, 'Body']);
});

test('filter: an AXSecureTextField role or subrole clears the value and counts', () => {
  for (const over of [{ role: 'AXSecureTextField' }, { role: 'AXTextField', subrole: 'AXSecureTextField' }]) {
    const e = event(over);
    const out = filterEvent(e, open(e), NO_RULES, [], ALL)!;
    assert.deepEqual([out.value, out.valueLen, out.shrink, out.edits], [null, null, null, null]);
  }
});

test('filter: a node labelled like a password clears the value and counts', () => {
  const e = event({ role: 'AXTextField', label: '支付密码' });
  const out = filterEvent(e, open(e), NO_RULES, [], ALL)!;
  assert.deepEqual([out.value, out.valueLen, out.shrink, out.edits], [null, null, null, null]);
});

test('filter: share_typed_text off drops the value', () => {
  const e = event({ kind: 'selection' });
  const out = filterEvent(e, open(e), NO_RULES, [], { ...ALL, allowTypedText: false })!;
  assert.deepEqual([out.value, out.valueLen], [null, 5]);
});

test('filter: sense_input_counts off drops the counts', () => {
  const e = event();
  const out = filterEvent(e, open(e), NO_RULES, [], { ...ALL, senseCounts: false })!;
  assert.deepEqual([out.value, out.valueLen, out.shrink, out.edits], ['hello', null, null, null]);
});

test('filter: redact_sensitive redacts the window, label and value', () => {
  const e = event({ window: 'mail a@b.com', label: 'token=abcdef', value: 'call 13800138000' });
  const out = filterEvent(e, open(e), NO_RULES, [], { ...ALL, redact: true })!;
  assert.deepEqual([out.window, out.label, out.value], ['mail [已遮蔽:邮箱]', 'token=[已遮蔽:密钥]', 'call [已遮蔽:电话]']);
  const kept = filterEvent(e, open(e), NO_RULES, [], ALL)!;
  assert.equal(kept.window, 'mail a@b.com');
});
