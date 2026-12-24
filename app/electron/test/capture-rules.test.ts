// readGate (src/common/capture-rules.ts): every rule for every purpose, one row per rule.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AttentionWindow, parseBlacklist } from '../src/common/attention.ts';
import { type CaptureWindow, readGate, type ReadRefusal, type ReadState } from '../src/common/capture-rules.ts';

const RULES = parseBlacklist({ mode: 'deny', bundle_ids: ['com.secret'], domains: ['bank.com'], title_patterns: ['^Private'] });
const OWN = 4000;
const SAFARI = { app: 'Safari', bundleId: 'com.apple.Safari' };

interface Row {
  rule: string;
  window?: Partial<AttentionWindow>;
  incognito?: boolean | null;
  secureInput?: boolean;
  state?: { screenOff?: boolean; shareWindowText?: boolean; paused?: boolean; readPlugin?: boolean };
  /** perception, timeline, control, live. */
  expect: [ReadRefusal | null, ReadRefusal | null, ReadRefusal | null, ReadRefusal | null];
}

const ROWS: Row[] = [
  { rule: 'nothing refuses', expect: [null, null, null, null] },
  { rule: 'blacklisted app', window: { bundleId: 'com.secret' }, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
  { rule: 'blacklisted title', window: { title: 'Private notes' }, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
  { rule: 'title unreadable under a title rule', window: { title: null }, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
  { rule: 'own process', window: { pid: OWN }, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
  { rule: 'secure input', secureInput: true, expect: ['secure_input', 'secure_input', 'secure_input', 'secure_input'] },
  { rule: 'screen locked or asleep', state: { screenOff: true }, expect: ['screen_off', 'screen_off', 'screen_off', 'screen_off'] },
  { rule: 'share_window_text off', state: { shareWindowText: false }, expect: ['window_text_off', 'window_text_off', null, null] },
  { rule: 'observation paused', state: { paused: true }, expect: ['paused', 'paused', null, 'paused'] },
  { rule: 'screen_reading and computer_use off', state: { readPlugin: false }, expect: [null, null, 'disabled', null] },
  { rule: 'browser window', window: { ...SAFARI, urlHost: 'example.com' }, expect: [null, null, null, null] },
  { rule: 'blacklisted domain', window: { ...SAFARI, urlHost: 'bank.com' }, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
  { rule: 'private browser window', window: SAFARI, incognito: true, expect: ['incognito', 'incognito', 'incognito', 'incognito'] },
  { rule: 'browser page and state unknown', window: SAFARI, incognito: null, expect: ['browser_unknown', 'browser_unknown', 'browser_unknown', 'browser_unknown'] },
  { rule: 'browser page known, state unknown', window: { ...SAFARI, urlHost: 'example.com' }, incognito: null, expect: ['browser_unknown', 'browser_unknown', null, null] },
  { rule: 'browser page without a site, state unknown', window: { ...SAFARI, urlHost: '' }, incognito: null, expect: ['browser_unknown', 'browser_unknown', null, null] },
  { rule: 'blacklisted domain, state unknown', window: { ...SAFARI, urlHost: 'bank.com' }, incognito: null, expect: ['blacklisted', 'blacklisted', 'blacklisted', 'blacklisted'] },
];

const PURPOSES: ReadState['purpose'][] = ['perception', 'timeline', 'control', 'live'];

function judge(row: Row, purpose: ReadState['purpose'], redact = true) {
  const w: CaptureWindow = {
    window: { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 702, windowId: 640, title: 'notes.txt', urlHost: null, ...row.window },
    incognito: row.incognito === undefined ? false : row.incognito, secureInput: row.secureInput ?? false,
  };
  const s = { shareWindowText: true, paused: false, readPlugin: true, screenOff: false, ...row.state };
  const common = { rules: RULES, ownPids: [OWN], screenOff: s.screenOff, redact };
  const state: ReadState = purpose === 'control' ? { ...common, purpose, readPlugin: s.readPlugin }
    : purpose === 'live' ? { ...common, purpose, paused: s.paused }
    : { ...common, purpose, shareWindowText: s.shareWindowText, paused: s.paused };
  return readGate(w, state);
}

for (const row of ROWS) {
  test(`readGate: ${row.rule}`, () => {
    PURPOSES.forEach((purpose, i) => assert.equal(judge(row, purpose).refusal, row.expect[i], purpose));
  });
}

test('readGate: the text is redacted for every purpose exactly when redact_sensitive is on', () => {
  for (const purpose of PURPOSES) for (const on of [true, false]) assert.equal(judge(ROWS[0]!, purpose, on).redact, on, purpose);
});

