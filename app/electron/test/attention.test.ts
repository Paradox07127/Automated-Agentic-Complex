import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { ErrorInput } from '../src/common/error-record.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { type AttentionSample, attentionPayload, type BlacklistRules, browserAsks, browserState, CallMic, CaptureTracker,
  coarseBeat, composeSample, decodeAttention, EMPTY_BLACKLIST, isBrowser, hides, InputActivity, parseBlacklist,
  redactFirstPass, redactSecondPass, redactText, Reflex, appKitY, helperY } from '../src/common/attention.ts';

const OWN = [4000];

test('a call app that records from another microphone than the default one is a call', () => {
  const client = (bundleId: string, runningInput: boolean) => ({ pid: 900, bundleId, app: null, runningInput, runningOutput: true });
  const mic = new CallMic();
  assert.equal(mic.update(0, false, [client('zoom.exe', false)], OWN), false);
  assert.equal(mic.update(1, false, [client('zoom.exe', true)], OWN), true);
  assert.equal(mic.update(2, false, [client('recorder.exe', true)], OWN), false);
  assert.equal(mic.update(3, null, null, OWN), null);
  // macOS: the state of the default microphone does not read, the clients do.
  assert.equal(mic.update(4, null, [client('us.zoom.xos', true)], OWN), true);
  assert.equal(mic.update(5, null, [client('com.apple.VoiceMemos', true)], OWN), null);
});

/** The cases agentd's brain/egress.py redact runs too. */
const REDACTION_CASES = resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/redaction-cases.json');

/** `attention.sample`'s result as examples/ok-attention.ndjson has it: Safari in front, TextEdit under the mouse. */
function reply(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: 1763539200.25,
    front: {
      pid: 611, name: 'Safari', app_id: 'com.apple.Safari', category: 'public.app-category.productivity',
      window: { window_id: 812, pid: 611, bounds: { x: 0, y: 25, width: 1440, height: 875 }, layer: 0, alpha: 1, title: 'Release notes', app_name: 'Safari', app_id: 'com.apple.Safari' },
    },
    mouse_window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
    idle_s: 1.4, locked: false, secure_input: false,
    focus_role: 'AXTextArea', focus_native_role: 'AXTextArea', focus_window_role: 'AXWindow', focus_window_native_role: 'AXWindow',
    focus_window_subrole: 'AXStandardWindow', camera_active: false, mic_active: null,
    audio_clients: [{ pid: 611, app_id: 'com.apple.Safari', name: 'Safari', running_input: false, running_output: true }],
    input_counters: { keys: 120345, left_clicks: 8812, right_clicks: 301, scrolls: 44120, moves: 991203 },
    input_idles: { key: 1.4, pointer: 0.2, scroll: 12, click: 3.5 },
    video_pids: [611], front_gpu_busy: null, capture_indicator: false, screen_mode: 'windowed',
    ...over,
  };
}

/** TextEdit in front, the default for rules that are not about browsers. */
const textEdit = (over: Record<string, unknown> = {}) => reply({
  front: {
    pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit', category: 'public.app-category.productivity',
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: 'notes.txt', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
  },
  ...over,
});

const ctx = (o: Partial<Parameters<typeof composeSample>[1]> = {}): Parameters<typeof composeSample>[1] => ({
  browser: { host: null, incognito: false }, displays: [{ x: 0, y: 0, width: 1440, height: 900 }], asleep: false,
  userSpeaking: null, sensed: { input: null, frontAudioOut: null }, screenCaptured: null, screenModeDecides: false, ...o,
});

const sample = (r: Record<string, unknown>, o: Partial<Parameters<typeof composeSample>[1]> = {}) =>
  composeSample(decodeAttention(r), ctx(o));

// Deny mode unless `json` says otherwise; `rules({})` reads every window but our own.
const rules = (json: Record<string, unknown>): BlacklistRules => parseBlacklist({ mode: 'deny', ...json });

const payload = (s: AttentionSample, bl: BlacklistRules = rules({}), redact = true) => attentionPayload(s, bl, OWN, redact);

// ---- The front title

/** TextEdit in front with the AX title of its focused window (`front.focused_window_title`). */
const withAxTitle = (axTitle: string | null, windowTitle = 'notes.txt', id = 'com.apple.TextEdit') => textEdit({
  front: { ...(textEdit().front as Record<string, unknown>), app_id: id, focused_window_title: axTitle,
    window: { window_id: 640, pid: 702, bounds: { x: 200, y: 120, width: 900, height: 600 }, title: windowTitle } },
});

test('privacy: the AX title goes through the same rules: incognito, title patterns, redaction, 256 code points', () => {
  for (const incognito of [null, true]) {
    assert.equal(sample(withAxTitle('Secret tab', 'x', 'com.apple.Safari'), { browser: { host: null, incognito } }).front?.title, null);
  }
  assert.deepEqual(payload(sample(withAxTitle('Payroll 2026', 'notes.txt')), rules({ title_patterns: ['Payroll'] })).front, { app: '<hidden>' });
  const mail = sample(withAxTitle('From a.b@example.com', 'Inbox'));
  assert.equal((payload(mail).front as Record<string, unknown>).title, 'From [已遮蔽:邮箱]');
  assert.equal([...((payload(sample(withAxTitle('𝄞'.repeat(300)))).front as Record<string, unknown>).title as string)].length, 256);
  assert.equal('title' in (payload(sample({ ...withAxTitle('AX'), secure_input: true })).front as Record<string, unknown>), false);
});

// ---- Privacy: blacklist

test('blacklist: a title pattern that does not compile hides every window, with a title or without', () => {
  const bl = rules({ title_patterns: ['(unclosed', '工资\\d+'] });
  const w = { app: 'Numbers', bundleId: 'com.apple.iWork.Numbers', pid: 1, windowId: 1, title: '预算', urlHost: null };
  assert.equal(hides(bl, w, OWN), true);
  assert.equal(hides(rules({ title_patterns: ['工资\\d+'] }), w, OWN), false);
  assert.equal(hides(bl, { ...w, title: '' }, OWN), true);
  assert.equal(hides(bl, { ...w, title: null }, OWN), true);
});

test('blacklist file: a title rule the shell cannot read is recorded once, as agentd records blacklist_pattern_invalid; one it translates is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blacklist-')), path = join(dir, 'blacklist.json'), records: ErrorInput[] = [];
  try {
    const file = new BlacklistFile(path, (e) => records.push(e));
    writeFileSync(path, JSON.stringify({ mode: 'deny', title_patterns: ['(?i)bank', '\\w+银行', '(unclosed'] }));
    file.rules();
    writeFileSync(path, JSON.stringify({ mode: 'deny', title_patterns: ['(?i)bank', '\\w+银行', '(unclosed', '(?P<a>x)(?P=a)'] }));
    const bl = file.rules();
    assert.deepEqual(records.map((e) => [e.component, e.code, JSON.parse(e.detail!.slice('title rule '.length, e.detail!.indexOf(' in ')))]),
      [['shell', 'blacklist_pattern_invalid', '(?i)bank'], ['shell', 'blacklist_pattern_invalid', '(unclosed'],
        ['shell', 'blacklist_pattern_invalid', '(?P<a>x)(?P=a)']]);
    assert.ok(records.every((e) => e.message.startsWith('blacklist.json title pattern not read: ')));
    assert.equal(hides(bl, { app: 'Notes', bundleId: 'com.apple.Notes', pid: 1, windowId: 1, title: 'notes', urlHost: null }, OWN), true);
    assert.equal(hides(bl, { app: 'Notes', bundleId: 'com.apple.Notes', pid: 1, windowId: 1, title: null, urlHost: null }, OWN), true);
    assert.equal(hides(parseBlacklist({ mode: 'deny', title_patterns: ['\\w+银行'] }),
      { app: 'Notes', bundleId: 'com.apple.Notes', pid: 1, windowId: 1, title: null, urlHost: null }, OWN), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blacklist: a rule list that is not a list of strings hides every window, as agentd does', () => {
  const w = { app: 'Vault', bundleId: 'com.secret', pid: 1, windowId: 1, title: 'Payroll', urlHost: null };
  assert.equal(hides(rules({ bundle_ids: ['com.secret', 5] }), w, OWN), true);
  assert.equal(hides(rules({ bundle_ids: ['com.secret', 5] }), { ...w, bundleId: 'com.other', title: null }, OWN), true);
  assert.equal(hides(rules({ bundle_ids: ['com.secret'] }), { ...w, bundleId: 'com.other', title: null }, OWN), false);
  assert.equal(hides(rules({ title_patterns: [null, 'Payroll'] }), { ...w, bundleId: 'com.other' }, OWN), true);
  assert.equal(hides(rules({ mode: 'allow', allow: { bundle_ids: [{}, 'com.other'] } }), { ...w, bundleId: 'com.other', title: null }, OWN), true);
  assert.equal(hides(rules({ mode: 'allow', allow: { bundle_ids: ['com.other'] } }), { ...w, bundleId: 'com.other', title: null }, OWN), false);
  for (const field of ['bundle_ids', 'app_names', 'domains', 'title_patterns']) {
    for (const value of ['com.secret', null, { a: 1 }]) {
      assert.deepEqual(rules({ [field]: value }), EMPTY_BLACKLIST, `${field} ${JSON.stringify(value)}`);
    }
  }
  for (const field of ['bundle_ids', 'app_names', 'domains']) {
    assert.deepEqual(rules({ allow: { [field]: 'com.other' } }), EMPTY_BLACKLIST, `allow.${field}`);
  }
  // An allow entry that is not an object cannot be read either, in deny mode too.
  for (const allow of [null, [], 'x', 5, ['com.other']]) {
    assert.deepEqual(rules({ allow }), EMPTY_BLACKLIST, `allow ${JSON.stringify(allow)}`);
    assert.equal(hides(rules({ allow }), { ...w, bundleId: 'com.other', title: null }, OWN), true, `allow ${JSON.stringify(allow)}`);
  }
  assert.equal(hides(rules({ allow: {} }), { ...w, bundleId: 'com.other', title: null }, OWN), false);
});

// ---- Privacy: allow list

test('allow list: no file and a file without mode are the empty allow list, which hides every window', () => {
  for (const bl of [EMPTY_BLACKLIST, parseBlacklist({}), parseBlacklist({ mode: 'other', bundle_ids: ['com.secret'] })]) {
    assert.equal(bl.mode, 'allow');
    assert.equal(bl.incognito, true);
    assert.equal(hides(bl, { app: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 1, windowId: 1, title: null, urlHost: null }, OWN), true);
    assert.equal(hides(bl, { app: 'Safari', bundleId: 'com.apple.Safari', pid: 1, windowId: 1, title: null, urlHost: 'github.com' }, OWN), true);
  }
  assert.deepEqual(parseBlacklist({}), EMPTY_BLACKLIST);
});

test('allow list: our own process and the Companion bundle id are hidden even when listed; incognito is always on', () => {
  const bl = rules({ mode: 'allow', incognito: false, allow: { bundle_ids: ['a.b', 'local.agenticcomplex.companion'] } });
  const w = { app: 'x', bundleId: 'a.b', pid: 4000, windowId: 1, title: null, urlHost: null };
  assert.equal(bl.incognito, true);
  assert.equal(hides(bl, w, OWN), true);
  assert.equal(hides(bl, { ...w, pid: 1, bundleId: 'local.agenticcomplex.companion' }, OWN), true);
  assert.equal(hides(bl, { ...w, pid: 1 }, OWN), false);
});

test('payload: a blacklisted front window is sent as app <hidden> only, and focus_window is null', () => {
  const s = sample(textEdit());
  const p = payload(s, rules({ bundle_ids: ['com.apple.TextEdit'] }));
  assert.deepEqual(p.front, { app: '<hidden>' });
  assert.equal(p.focus_window, null);
});

test('payload: the mouse window is hidden when blacklisted or when it is the hidden front window', () => {
  const s = sample(reply({
    mouse_window: { window_id: 640, pid: 702, bounds: { x: 0, y: 0, width: 1, height: 1 }, title: 't', app_name: 'TextEdit', app_id: 'com.apple.TextEdit' },
  }), { browser: { host: null, incognito: false } });
  assert.deepEqual(payload(s, rules({ bundle_ids: ['com.apple.TextEdit'] })).mouse, { app: '<hidden>' });
  const same = sample(textEdit());
  assert.deepEqual(payload(same, rules({ title_patterns: ['notes'] })).mouse, { app: '<hidden>' });
  assert.deepEqual(payload(same).mouse, { app: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 702, window_id: 640 });
});

// ---- Privacy: incognito and browsers

test('browserState: the url_host is put in agentd\'s normal form, the lower-case A-label without the root dot', () => {
  const host = (url_host: string) => browserState('chrome.exe', { ok: true, result: { url_host, incognito: false, window_id: 1 } }, 1).host;
  // The Windows helper reads the address bar, which shows an IDN in Unicode.
  assert.equal(host('München.de'), 'xn--mnchen-3ya.de');
  assert.equal(host('Example.COM.'), 'example.com');
  assert.equal(host('a b'), null);
  const rules = parseBlacklist({ mode: 'deny', domains: ['xn--mnchen-3ya.de', 'example.com'] });
  for (const h of ['münchen.de', 'www.example.com.']) {
    const w = { app: 'Chrome', bundleId: 'chrome.exe', pid: 1, windowId: 1, title: null, urlHost: host(h) };
    assert.equal(hides(rules, w, OWN), true, h);
  }
});

test('browserState: a tab answer tells about the window only when it names that window', () => {
  const state = (window_id: number | null | undefined, windowId: number | null) => browserState('com.google.Chrome',
    { ok: true, result: { url_host: 'docs.example', incognito: false, ...window_id === undefined ? {} : { window_id } } }, windowId);
  const unknown = { host: null, incognito: null };
  assert.deepEqual(state(7, 7), { host: 'docs.example', incognito: false });
  assert.deepEqual(state(8, 7), unknown, 'the tab of another window of that browser');
  assert.deepEqual(state(null, 7), unknown, 'the helper cannot tell the window');
  assert.deepEqual(state(7, null), unknown, 'no window asked about');
  assert.deepEqual(state(undefined, 7), unknown, 'an answer that names no window');
});

test('composeSample: a browser window whose incognito state is not false gets no title', () => {
  assert.equal(sample(reply(), { browser: { host: 'apple.com', incognito: null } }).front?.title, null);
  assert.equal(sample(reply(), { browser: { host: null, incognito: true } }).front?.title, null);
  const normal = sample(reply(), { browser: { host: 'apple.com', incognito: false } });
  assert.equal(normal.front?.title, 'Release notes');
  assert.equal(normal.front?.urlHost, 'apple.com');
  assert.equal(normal.frontIncognito, false);
});

test('payload: a browser of unknown incognito state sends only app and bundle_id', () => {
  const s = sample(reply(), { browser: { host: 'apple.com', incognito: null } });
  assert.deepEqual(payload(s).front, { app: 'Safari', bundle_id: 'com.apple.Safari' });
});

test('Windows: a browser by its executable name is a browser of unknown incognito state, so it sends no title', () => {
  for (const id of ['chrome.exe', 'msedge.exe', 'brave.exe', 'firefox.exe', 'arc.exe']) {
    assert.equal(isBrowser(id), true, id);
    assert.equal(browserAsks(id), id === 'chrome.exe' || id === 'msedge.exe', id);
    assert.deepEqual(browserState(id, null, 1), { host: null, incognito: null }, id);
  }
  assert.equal(isBrowser('notepad.exe'), false);
  assert.deepEqual(browserState('notepad.exe', null, 1), { host: null, incognito: false });
});

test('Windows: a packaged app is known only by its AUMID and may be a browser, so its private state is unknown and it sends no title', () => {
  const aumid = 'Contoso.Browser_8abcdefgh1234!App';
  assert.deepEqual(browserState(aumid, null, 3), { host: null, incognito: null });
  const s = sample(reply({ front: { pid: 9, name: 'Contoso Browser', app_id: aumid,
    window: { window_id: 3, pid: 9, bounds: { x: 0, y: 25, width: 800, height: 600 }, title: 'Private tab' } } }), { browser: browserState(aumid, null, 3) });
  assert.equal(s.front?.title, null);
  assert.deepEqual(payload(s).front, { app: 'Contoso Browser', bundle_id: aumid });
});

// ---- Privacy: secure input, redaction, title length

test('payload: secure input leaves the title key out', () => {
  const p = payload(sample(textEdit({ secure_input: true })));
  assert.equal('title' in (p.front as Record<string, unknown>), false);
  assert.equal(p.secure_input, true);
});

test('payload: the title is redacted while redact_sensitive is on, and sent as read when off', () => {
  const s = sample(textEdit({ front: { pid: 702, name: 'Mail', app_id: 'com.apple.mail', window: { window_id: 5, pid: 702, bounds: { x: 0, y: 0, width: 1, height: 1 }, title: 'From a.b@example.com' } } }));
  assert.equal((payload(s).front as Record<string, unknown>).title, 'From [已遮蔽:邮箱]');
  assert.equal((payload(s, rules({}), false).front as Record<string, unknown>).title, 'From a.b@example.com');
});

test('redactText: credentials, secret values, API keys and the key vectors of agentd\'s egress tests; the same words in prose stay', () => {
  const key = '[已遮蔽:密钥]';
  for (const [given, sent] of [
    ['Explain basic arithmetic to me', 'Explain basic arithmetic to me'], ['Basic concepts first', 'Basic concepts first'],
    ['client_secret=s3cr3tvalue', 'client_secret=[已遮蔽:密钥]'], ['passwd=hunter2', 'passwd=[已遮蔽:密钥]'],
    ['token=abc123, next', 'token=[已遮蔽:密钥], next'], ['SECRET: hunter2', 'SECRET: [已遮蔽:密钥]'],
    ['ghp_ABCDEFGH12345678', '[已遮蔽:密钥]'], ['xsk-abcdefgh1234', 'xsk-abcdefgh1234'],
    ['2026-11-20T10:00 report', '2026-11-20T10:00 report'], ['No secrets here', 'No secrets here'],
    ['SECRET_KEY=abcd1234efgh', `SECRET_KEY=${key}`], ['PRIVATE_KEY=abc', `PRIVATE_KEY=${key}`],
    ['export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', `export AWS_SECRET_ACCESS_KEY=${key}`],
    ['api_key_v2=abc123', `api_key_v2=${key}`], ['csrf_token=abc123', `csrf_token=${key}`],
    ['secretKey=abc', `secretKey=${key}`], ['authToken=abc123xyz', `authToken=${key}`], ['appSecret=hunter22', `appSecret=${key}`],
    ['{"botToken":"123:ABCdef"}', `{"botToken":"${key}"}`],
    ['Authorization: Token abc', `Authorization: ${key}`], ['Authorization: Negotiate YIIabc', `Authorization: ${key}`],
    ['Authorization: Digest username="a", response="6629fae4"\nnext', `Authorization: ${key}\nnext`],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK+/=\nabcDEF==\n-----END RSA PRIVATE KEY-----\nEND', '[已遮蔽:私钥]\nEND'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n', '[已遮蔽:私钥]'],
    ['id AKIA1234567890ABCDEF end', `id ${key} end`], ['xoxb-123-abc', key], ['xoxp-123-abc', key],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', key], ['github_pat_abcdef', key], ['ghp_abcdef', key],
    ['+12345678', '[已遮蔽:电话]'], ['+123456789012345', '[已遮蔽:电话]'],
    ['@@ -1,2 +1,2 @@\n+13800138000', '@@ -1,2 +1,2 @@\n[已遮蔽:电话]'], ['abc+16623666926', 'abc[已遮蔽:电话]'],
    ['"x\\n13800138000"', '"x\\n[已遮蔽:电话]"'], ['ssh deploy@10.0.0.12', 'ssh [已遮蔽:邮箱]'], ['电话：１３８００１３８０００', '电话：[已遮蔽:电话]'],
  ]) assert.equal(redactText(given!), sent, given);
  // An Authorization header value whatever its shape.
  for (const [given, secret] of [['Authorization: Bearer abcdefgh', 'abcdefgh'], ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['Authorization: Basic concepts', 'concepts']]) assert.ok(!redactText(given!).includes(secret!), given);
  // A scheme after an escaped line break.
  assert.ok(!redactText('x\\nBearer 8pLmQ2vR7sT9uW1xY3zA5bCd').includes('8pLmQ2vR7sT9uW1xY3zA5bCd'));
  // A + that is a space in a URL's query stays.
  assert.equal(redactText('https://example.com/s?q=foo+592442350&page=2'), 'https://example.com/s?q=foo+592442350&page=2');
  // Only `+` numbers and Chinese mobiles are phones; long digit runs, version numbers and failed checks stay.
  for (const kept of ['Meeting 10 20 30 40 50', 'token_count=5', 'secretary: Alice', '12345678901234567890', '991380013800099',
    '1.2.3', 'sk-short', '+1234567', '+1234567890123456', '@@ -1,2 +1,2 @@\n+12345678', 'abc13800138000', 'react@18.2.0',
    '共 １２３ 元']) assert.equal(redactText(kept), kept, kept);
});

test('redactText: credentials across lines, glued or after odd spaces, as test_egress.py masks them; the label forms left alone stay', () => {
  const key = '[已遮蔽:密钥]';
  for (const [given, sent] of [
    // agentd reads a text opening with `{` as JSON; the shell finds the value on the line after its name.
    ['{\n  "password":\n    "hunter22secret"\n}', `{\n  "password":\n    "${key}"\n}`],
    ['x {\n  "password":\n    "hunter22secret"\n}', `x {\n  "password":\n    "${key}"\n}`],
    ['password:\u00a0hunter22secret', `password:\u00a0${key}`],
    ['Authorization: Bearer\n abcdef0123456789xyz', `Authorization: Bearer\n ${key}`],
    ['Authorization: Token\n\tabc123secret', `Authorization: ${key}`],
    ['DBPASSWORD=hunter22', `DBPASSWORD=${key}`], ['AWSSECRETACCESSKEY=1234', `AWSSECRETACCESSKEY=${key}`],
    ['DBPASSWORD: hunter22', `DBPASSWORD: ${key}`], ['mytoken=abc123', `mytoken=${key}`],
    ['PASSWORD=<actual-secret', `PASSWORD=${key}`], ['password=abc；xyz', `password=${key}`],
    ['+1 2025550.123', '[已遮蔽:电话]'], ['+44 12345678.901', '[已遮蔽:电话]'], ['+1 415 555 2671.5', '[已遮蔽:电话]'],
    ['password:\nhunter2xyz', `password:\n${key}`], ['Enter your password:\n  Hunter2abc then OK', `Enter your password:\n  ${key} then OK`],
    ['  api_key:\n    correcthorse\nnext', `  api_key:\n    ${key}\nnext`], ['db:\n  password:\n    "s3cr3t pass"', `db:\n  password:\n    "${key}"`],
    ['Authorization:\nToken abcdef123456\nHost: x', `Authorization:\n${key}\nHost: x`], ['密码：\nAbc123456', `密码：\n${key}`],
    ['PuTTY-User-Key-File-3: ssh-ed25519\r\nEncryption: none\r\nPrivate-Lines: 1\r\nAAAAIGx0\r\nPrivate-MAC: 1b2c\r\nnext', '[已遮蔽:私钥]\r\nnext'],
  ]) {
    assert.equal(redactText(given!), sent, given);
    assert.equal(redactText(sent!), sent, `second pass: ${given}`);
  }
  for (const kept of ['Password:\n    Then click OK', 'PASSWORDLESS=1', 'Password:\nForgot password?', 'class AuthToken:\n    pass',
    '密码：\n请联系管理员', 'token:\n  type: oauth2',
    'password=<your password here>', 'api_key=<YOUR_API_KEY>', '+1.25 -0.5 3.75 4.0', 'class WithToken:\n    """The relay."""']) {
    assert.equal(redactText(kept), kept, kept);
  }
});

test('redactText: every shared case, named or generated around secrets of each kind, comes out as agentd\'s and stays on a second pass', () => {
  const shared = JSON.parse(readFileSync(REDACTION_CASES, 'utf8')) as {
    cases: { name: string; text: string; redacted: string }[]; generated: { cases: [string, string][] } };
  for (const { name, text, redacted } of shared.cases) assert.equal(redactText(text), redacted, `shared: ${name}`);
  for (const [text, redacted] of shared.generated.cases) {
    assert.equal(redactText(text), redacted, JSON.stringify(text));
    assert.equal(redactText(redacted), redacted, `second pass: ${JSON.stringify(text)}`);
  }
});

const MARKER = /\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]/gu;
const LABELS = ['密钥', '邮箱', '电话', '私钥', '银行卡', '身份证', '社会安全号'];
const firstPassCases = () => (JSON.parse(readFileSync(REDACTION_CASES, 'utf8')) as { first_pass: { cases: [string, string][] } }).first_pass.cases;

/** Whether `masked` is `first` with runs of characters outside markers each replaced by a marker, every marker of `first`
 *  kept where it stood. */
function masksMore(first: string, masked: string): boolean {
  const tokens = (text: string) => text.split(new RegExp(`(${MARKER.source})`, 'u')).flatMap((part, i) => (i % 2 ? [part] : [...part]));
  const a = tokens(first), b = tokens(masked);
  const seen = new Set<string>(), todo: [number, number, boolean][] = [[0, 0, false]];
  while (todo.length > 0) {
    const [i, j, eating] = todo.pop()!;
    if (seen.has(`${i},${j},${eating}`)) continue;
    seen.add(`${i},${j},${eating}`);
    if (i === a.length && j === b.length) return true;
    // A marker is the only token longer than one code point.
    const plain = i < a.length && a[i]!.length <= 2;
    if (eating && plain) todo.push([i + 1, j, true]);
    if (i < a.length && j < b.length && a[i] === b[j]) todo.push([i + 1, j + 1, false]);
    if (plain && j < b.length && b[j]!.length > 2) todo.push([i + 1, j + 1, true]);
  }
  return false;
}

/** `text` with one to three characters JavaScript and agentd's Python read apart put in, at places `random` picks. */
function readApart(random: () => number, text: string): string {
  const pool = ['\ufeff', '\x1c', '\x1d', '\x1e', '\x1f', '\x85', '\u2028', 'İ', 'ı', 'ſ', 'K', '\u3000', '\u00a0', '\u200b', '：', '＝', '😀'];
  for (let n = 1 + Math.floor(random() * 3); n > 0; n--) {
    const at = Math.floor(random() * (text.length + 1));
    text = text.slice(0, at) + pool[Math.floor(random() * pool.length)] + text.slice(at);
  }
  return text;
}

test('redactFirstPass: each text comes out as the shared first-pass cases have it', () => {
  for (const [text, first] of firstPassCases()) assert.equal(redactFirstPass(text), first, JSON.stringify(text));
});

test('redactText: the second pass only replaces text the first left in view with markers, and where JavaScript and agentd read a text apart the shell hides what agentd\'s reading hides too', () => {
  let seed = 20261222;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const texts = firstPassCases().map(([text]) => text);
  for (const text of [...texts, ...texts.map((t) => readApart(random, t))]) {
    const first = redactFirstPass(text), masked = redactText(text);
    assert.ok(masksMore(first, masked), `${JSON.stringify(text)}: ${JSON.stringify(first)} -> ${JSON.stringify(masked)}`);
    if (!/[\ufeff\x1c-\x1f\x85İıſ]/u.test(text)) assert.equal(masked, redactSecondPass(first), JSON.stringify(text));
  }
  // agentd's value runs on past a byte order mark, which JavaScript's \s holds.
  assert.equal(redactText('password=abc\ufeffdef'), 'password=[已遮蔽:密钥][已遮蔽:密钥]');
  assert.equal(redactText('token: Bearer abc123_TOKEN = \'x\''), 'token: Bearer [已遮蔽:密钥] = \'[已遮蔽:密钥]\'');
});

test('redactText: a label over the next line and a PuTTY key stay linear on 200 000 characters', () => {
  const n = 200000;
  for (const body of ['password:\n'.repeat(n / 10), `password:${'\n'.repeat(n)},`, `token:\n${'a'.repeat(n)}`, `密码：\n${'a'.repeat(n)}位`,
    `Authorization:\nToken a${' '.repeat(n)}`, `- token:\n  "${'a'.repeat(n)}`, 'PuTTY-User-Key-File-2:'.repeat(n / 22)]) {
    const start = performance.now();
    redactText(body);
    assert.ok(performance.now() - start < 1000, JSON.stringify(body.slice(0, 30)));
  }
});

test('redactSecondPass: a marker alone passes unchanged', () => {
  for (const label of LABELS) {
    const marker = `[已遮蔽:${label}]`;
    assert.equal(redactSecondPass(marker), marker);
    assert.equal(redactSecondPass(`${marker}${marker} ${marker}`), `${marker}${marker} ${marker}`);
  }
});

// ---- Scene: fullscreen, video, GPU

test('Reflex: Windows keeps the helper\'s y (C3 in physical pixels, y down)', () => {
  const s = sample(textEdit({ video_pids: [702] }));
  assert.deepEqual(new Reflex(helperY).update(s, 900, { x: 10, y: 20, width: 300, height: 200 }), { kind: 'video', rect: { x: 10, y: 20, width: 300, height: 200 } });
  assert.equal(appKitY(20, 200, 900), 680);
});

// ---- Microphone, audio apps, screen capture

test('CaptureTracker: our own capture keeps the value from before it', () => {
  const t = new CaptureTracker();
  assert.equal(t.update(100, false, false, false, false), false);
  assert.equal(t.update(101, true, false, false, true), false);
  assert.equal(t.update(102, true, false, false, false), true);
});

// ---- The coarse beat

const COARSE_KEYS = ['ts', 'idle_s', 'locked', 'asleep', 'edge', 'fullscreen', 'front_video', 'front_audio_out', 'front_gpu', 'camera_active',
  'mic_active', 'screen_captured', 'screen_mode', 'user_speaking', 'input'];
const SNAPSHOT: ReturnType<InputActivity['record']> = { idles: { key: 1.4, pointer: 0.2, scroll: 12, click: 3.5 }, keys10s: 3, keys60s: 9, clicks10s: 2, scrolls30s: 1,
  moves10s: 5, switches60s: 1, nearClicks10s: 4 };

test('input counts add up over the beats; after a gap with no record (paused, switch off) the counters start a fresh baseline', () => {
  const idles = { key: 1, pointer: 1, scroll: 1, click: 1 };
  const counters = (keys: number) => ({ keys, leftClicks: keys, rightClicks: 0, scrolls: keys, moves: keys });
  const a = new InputActivity();
  a.record(1000, counters(100), 'com.apple.TextEdit', idles);
  a.record(1002, counters(110), 'com.apple.TextEdit', idles);
  const beat = a.record(1004, counters(130), 'com.apple.TextEdit', idles);
  assert.deepEqual([beat.keys10s, beat.keys60s, beat.clicks10s, beat.scrolls30s, beat.moves10s], [30, 30, 30, 30, 30]);
  // An hour with no record while the helper's counters kept counting 8000 keys.
  const after = a.record(4604, counters(8130), 'com.apple.TextEdit', idles);
  assert.deepEqual([after.keys10s, after.keys60s, after.clicks10s, after.scrolls30s, after.moves10s], [0, 0, 0, 0, 0]);
  const next = a.record(4606, counters(8135), 'com.apple.TextEdit', idles);
  assert.deepEqual([next.keys10s, next.keys60s], [5, 5]);
});

const coarse = (r: Record<string, unknown>, o: Partial<Parameters<typeof coarseBeat>[1]> = {}, input = true) => coarseBeat(decodeAttention(r), {
  displays: [{ x: 0, y: 0, width: 1440, height: 900 }], asleep: false, edge: null, userSpeaking: null, screenCaptured: null, callMic: null,
  input: null, screenModeDecides: false, ...o,
}, { input });

test('coarseBeat: only the coarse keys whatever the reading holds; input only while sense_input_counts is on', () => {
  const r = reply({
    front: { pid: 611, name: 'Safari', app_id: 'com.apple.Safari', category: 'public.app-category.productivity', focused_window_title: 'Bank — Statement',
      window: { window_id: 812, pid: 611, bounds: { x: 0, y: 0, width: 1440, height: 900 }, title: 'Release notes', app_name: 'Safari', app_id: 'com.apple.Safari' } },
    mic_active: true, front_gpu_busy: 0.3,
    audio_clients: [{ pid: 611, app_id: 'com.apple.Safari', name: 'Safari', running_input: false, running_output: true },
      { pid: 9, app_id: 'us.zoom.xos', name: 'zoom.us', running_input: true, running_output: null }],
  });
  const on = coarse(r, { input: SNAPSHOT, edge: 'lock', asleep: true, userSpeaking: true, screenCaptured: false, callMic: true });
  assert.ok(Object.keys(on).every((k) => COARSE_KEYS.includes(k)), Object.keys(on).join(' '));
  assert.deepEqual(on, {
    ts: 1763539200.25, idle_s: 1.4, locked: false, asleep: true, edge: 'lock', fullscreen: true, front_video: true, front_audio_out: true,
    front_gpu: 0.3, camera_active: false, mic_active: true, screen_captured: false, screen_mode: 'windowed', user_speaking: true,
    input: { key_idle_s: 1.4, pointer_idle_s: 0.2, keys_10s: 3, keys_60s: 9, switches_60s: 1 },
  });
  for (const s of ['Safari', 'Release notes', 'Bank', 'zoom', '812', '611', 'productivity']) assert.ok(!JSON.stringify(on).includes(s), s);
  const off = coarse(r, { input: SNAPSHOT }, false);
  assert.equal('input' in off, false);
  assert.ok(Object.keys(off).every((k) => COARSE_KEYS.includes(k)));
});

test('fullscreen: Windows takes it from screen_mode, so a maximized window on a display without a taskbar is not; macOS from the bounds', () => {
  const covering = (mode: string | null) => textEdit({ screen_mode: mode,
    front: { pid: 702, name: 'Code', app_id: 'Code.exe', window: { window_id: 640, pid: 702, bounds: { x: 0, y: 0, width: 1440, height: 900 }, title: null } } });
  const read = (mode: string | null, screenModeDecides: boolean) =>
    [sample(covering(mode), { screenModeDecides }).fullscreen, coarse(covering(mode), { screenModeDecides }).fullscreen];
  assert.deepEqual(read('windowed', true), [false, false]);
  assert.deepEqual(read('fullscreen', true), [true, true]);
  assert.deepEqual(read('exclusive', true), [true, true]);
  assert.deepEqual(read(null, true), [true, true]);
  assert.equal(sample(textEdit({ screen_mode: 'exclusive' }), { screenModeDecides: true }).fullscreen, true);
  // macOS keeps reading the bounds whatever screen_mode says.
  assert.deepEqual(read('windowed', false), [true, true]);
  assert.equal(sample(textEdit({ screen_mode: 'fullscreen' }), { screenModeDecides: false }).fullscreen, false);
});

test('CallMic: packaged Teams, known by its AUMID, is a call at the first sample; a packaged app named alike is not', () => {
  const first = (bundleId: string) => new CallMic().update(1000, true,
    [{ pid: 702, bundleId, app: null, runningInput: true, runningOutput: null }], OWN);
  assert.equal(first('MSTeams_8wekyb3d8bbwe!MSTeams'), true);
  assert.equal(first('ms-teams.exe'), true);
  for (const id of ['MSTeamsRecorder_8wekyb3d8bbwe!App', 'Contoso.Recorder_abc123!MSTeams', 'Microsoft.WindowsSoundRecorder_8wekyb3d8bbwe!App']) {
    assert.equal(first(id), false, id);
  }
});
