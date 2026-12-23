// What the activity recorder may queue of an event (src/common/activity.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ActivityEvent, type ActivityPolicy, captureWindow, filterEvent } from '../src/common/activity.ts';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';

const event = (over: Partial<ActivityEvent> = {}): ActivityEvent => ({
  ts: 100, kind: 'value', app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window: 'notes.txt', url_host: null,
  doc: '/Users/u/notes.txt', role: 'AXTextArea', subrole: null, label: 'Body', value: 'hello', value_len: 5, shrink: 1, edits: 3, ...over,
});
const front = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});
const ALL: ActivityPolicy = { allowTypedText: true, senseCounts: true, redact: false };

test('captureWindow trusts the front sample only for the same pid and title; another browser or packaged window is of unknown private state', () => {
  const tab = front({ app: 'Safari', bundleId: 'com.apple.Safari', title: 'Inbox', urlHost: 'mail.example.com' });
  for (const [over, incognito, title, host, kept] of [
    [{ window: 'Inbox' }, false, 'Inbox', 'mail.example.com', false],
    [{ window: null }, true, 'Inbox', 'mail.example.com', true],
    [{ window: 'Bank' }, false, 'Bank', null, null],
    [{ window: 'x', pid: 9, bundle_id: 'Vendor.Browser_abc123!App' }, false, 'x', null, null],
    [{ window: 'x', pid: 9, bundle_id: 'com.apple.TextEdit' }, null, 'x', null, false],
  ] as const) {
    const w = captureWindow(event({ bundle_id: 'com.apple.Safari', ...over }), tab, incognito, false);
    assert.deepEqual([w.window.title, w.window.urlHost, w.incognito], [title, host, kept], JSON.stringify(over));
  }
});

test('filter: a private window keeps only its app; secure input, a password field and each switch that is off drop the text or the counts', () => {
  const only = { ...event(), window: null, doc: null, role: null, label: null, value: null, value_len: null, shrink: null, edits: null };
  const filter = (over: Partial<ActivityEvent>, policy: Partial<ActivityPolicy> = {}, incognito: boolean | null = false, secureInput = false) =>
    filterEvent(event(over), { window: front(), incognito, secureInput }, parseBlacklist({ mode: 'deny', incognito: true }), [], { ...ALL, ...policy })!;
  assert.deepEqual(filter({}, {}, true), only);
  assert.deepEqual(filter({}, {}, null), only);
  const read = (e: ActivityEvent) => [e.value, e.value_len, e.shrink, e.edits];
  const none = [null, null, null, null];
  assert.deepEqual(read(filter({}, {}, false, true)), none);
  for (const over of [{ role: 'AXSecureTextField' }, { role: 'AXTextField', subrole: 'AXSecureTextField' }, { role: 'AXTextField', label: '支付密码' }]) {
    assert.deepEqual(read(filter(over)), none, JSON.stringify(over));
  }
  assert.deepEqual(read(filter({}, { allowTypedText: false })), [null, 5, 1, 3]);
  assert.deepEqual(read(filter({}, { senseCounts: false })), ['hello', null, null, null]);
  const private_ = filter({ window: 'mail a@b.com', label: 'token=abcdef', value: 'call 13800138000' }, { redact: true });
  assert.deepEqual([private_.window, private_.label, private_.value], ['mail [已遮蔽:邮箱]', 'token=[已遮蔽:密钥]', 'call [已遮蔽:电话]']);
});
