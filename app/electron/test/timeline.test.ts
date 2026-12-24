// What the timeline recorder may queue of a record (src/common/timeline.ts), and the window a typed one is judged by (src/common/typing.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';
import type { CaptureWindow } from '../src/common/capture-rules.ts';
import { filterRecord, type TimelinePolicy, type TimelineRecord } from '../src/common/timeline.ts';
import { captureWindow } from '../src/common/typing.ts';

const NO_RULES = parseBlacklist({});
const ALL: TimelinePolicy = { allowActions: true, allowWindowText: true, allowTypedText: true, senseCounts: true, redact: false };

const front = (over: Partial<AttentionWindow> = {}): AttentionWindow => ({
  app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...over,
});
const open = (over: Partial<CaptureWindow> = {}): CaptureWindow => ({ window: front(), incognito: false, secureInput: false, ...over });

const record = (over: Partial<TimelineRecord> = {}): TimelineRecord => ({
  ts: 100, kind: 'click', app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640, window_title: 'notes.txt',
  url_host: null, doc: '/Users/u/notes.txt', target: { role: 'AXButton', subrole: null, title: 'Save', description: null, identifier: null, value: 'draft' },
  keys: null, text: 'hello', tree: { mode: 'diff', text: '+ button "Saved"' }, value_len: 5, shrink: 1, edits: 3, ...over,
});

test('filter: a window on the exclusion list is dropped, another one stays', () => {
  const deny = parseBlacklist({ bundle_ids: ['com.apple.TextEdit'] });
  assert.equal(filterRecord(record(), open(), deny, [], ALL), null);
  assert.deepEqual(filterRecord(record(), open(), parseBlacklist({ bundle_ids: ['com.apple.Notes'] }), [], ALL), record());
});

test('filter: our own pid, an incognito window, a browser of unknown state and text not shared are dropped', () => {
  assert.equal(filterRecord(record(), open(), NO_RULES, [702], ALL), null);
  const safari = front({ app: 'Safari', bundleId: 'com.apple.Safari', urlHost: 'example.com' });
  assert.equal(filterRecord(record(), open({ window: safari, incognito: true }), NO_RULES, [], ALL), null);
  assert.equal(filterRecord(record(), open({ window: safari, incognito: null }), NO_RULES, [], ALL), null);
  const untyped = filterRecord(record(), open(), NO_RULES, [], { ...ALL, allowTypedText: false })!;
  assert.deepEqual([untyped.text, untyped.target!.value, untyped.tree!.text], [null, null, '+ button "Saved"']);
  const treeless = filterRecord(record(), open(), NO_RULES, [], { ...ALL, allowWindowText: false })!;
  assert.deepEqual([treeless.tree, treeless.text], [null, 'hello']);
});

test('filter: secure input or a secure target loses the text, the value, the tree and the shortcut keys', () => {
  const secure = filterRecord(record(), open({ secureInput: true }), NO_RULES, [], ALL)!;
  assert.deepEqual([secure.text, secure.target!.value, secure.tree, secure.target!.title], [null, null, null, 'Save']);
  const field = record({ target: { role: 'AXTextField', subrole: 'AXSecureTextField', title: null, description: null, identifier: null,
    value: 'hunter2' } });
  const out = filterRecord(field, open(), NO_RULES, [], ALL)!;
  assert.deepEqual([out.text, out.target!.value, out.tree], [null, null, null]);
  const labelled = filterRecord(record({ target: { ...record().target!, role: 'AXTextField', title: '密码' } }), open(), NO_RULES, [], ALL)!;
  assert.deepEqual([labelled.text, labelled.target!.value, labelled.tree], [null, null, null]);
  const keyed = record({ kind: 'shortcut', keys: 'ctrl+h' });
  assert.equal(filterRecord(keyed, open({ secureInput: true }), NO_RULES, [], ALL)!.keys, null);
  assert.equal(filterRecord({ ...keyed, target: field.target }, open(), NO_RULES, [], ALL)!.keys, null);
  assert.equal(filterRecord(keyed, open(), NO_RULES, [], ALL)!.keys, 'ctrl+h');
  const staticLabel = filterRecord(record({ target: { ...record().target!, title: '密码' } }), open(), NO_RULES, [], ALL)!;
  assert.equal(staticLabel.text, 'hello');
});

test('filter: a clicked static text is named by its text, which is window text', () => {
  const text = record({ target: { role: 'AXStaticText', subrole: null, title: 'Count 2', description: null, identifier: null, value: null } });
  assert.equal(filterRecord(text, open(), NO_RULES, [], ALL)!.target!.title, 'Count 2');
  assert.equal(filterRecord(text, open(), NO_RULES, [], { ...ALL, allowWindowText: false })!.target!.title, null);
  assert.equal(filterRecord(record(), open(), NO_RULES, [], { ...ALL, allowWindowText: false })!.target!.title, 'Save');
  assert.equal(filterRecord({ ...text, target: { ...text.target!, title: 'secret' } }, open({ secureInput: true }), NO_RULES, [], ALL)!
    .target!.title, null, 'secure input keeps no shown text either');
});

test('filter: redact masks the text, the value, the tree and the window title', () => {
  const mail = 'mail me at a.b@example.com';
  const r = record({ text: mail, window_title: `Inbox ${mail}`, tree: { mode: 'full', text: `row "${mail}"` },
    target: { ...record().target!, value: 'token=abc123' } });
  const out = filterRecord(r, open(), NO_RULES, [], { ...ALL, redact: true })!;
  assert.deepEqual([out.text, out.window_title, out.tree!.text, out.target!.value],
    ['mail me at [已遮蔽:邮箱]', 'Inbox mail me at [已遮蔽:邮箱]', 'row "mail me at [已遮蔽:邮箱]"', 'token=[已遮蔽:密钥]']);
  assert.deepEqual(filterRecord(r, open(), NO_RULES, [], ALL), r);
});

test('filter: without share_actions only where the input was, what was typed and what was selected pass', () => {
  const kinds = ['focus', 'window', 'click', 'context_menu', 'shortcut', 'submit', 'text_input', 'selection'] as const;
  const kept = kinds.filter((kind) => filterRecord(record({ kind }), open(), NO_RULES, [], { ...ALL, allowActions: false }));
  assert.deepEqual(kept, ['focus', 'text_input', 'selection']);
});

test('filter: secure input, a password field and sense_input_counts off keep how much was typed out', () => {
  const counts = (r: TimelineRecord | null) => [r!.value_len, r!.shrink, r!.edits];
  const none = [null, null, null], password = { ...record().target!, role: 'AXSecureTextField' };
  assert.deepEqual(counts(filterRecord(record(), open(), NO_RULES, [], { ...ALL, allowTypedText: false })), [5, 1, 3]);
  assert.deepEqual(counts(filterRecord(record(), open(), NO_RULES, [], { ...ALL, senseCounts: false })), none);
  assert.deepEqual(counts(filterRecord(record(), open({ secureInput: true }), NO_RULES, [], ALL)), none);
  assert.deepEqual(counts(filterRecord(record({ target: password }), open(), NO_RULES, [], ALL)), none);
});

test('captureWindow trusts the front sample only for the same pid and title; another browser or packaged window is of unknown private state', () => {
  const tab = front({ app: 'Safari', bundleId: 'com.apple.Safari', title: 'Inbox', urlHost: 'mail.example.com' });
  for (const [over, incognito, title, host, kept] of [
    [{ window_title: 'Inbox' }, false, 'Inbox', 'mail.example.com', false],
    [{ window_title: null }, true, 'Inbox', 'mail.example.com', true],
    [{ window_title: 'Bank' }, false, 'Bank', null, null],
    [{ window_title: 'x', pid: 9, bundle_id: 'Vendor.Browser_abc123!App' }, false, 'x', null, null],
    [{ window_title: 'x', pid: 9, bundle_id: 'com.apple.TextEdit' }, null, 'x', null, false],
  ] as const) {
    const w = captureWindow(record({ bundle_id: 'com.apple.Safari', ...over }), tab, incognito, false);
    assert.deepEqual([w.window.title, w.window.urlHost, w.incognito], [title, host, kept], JSON.stringify(over));
  }
});
