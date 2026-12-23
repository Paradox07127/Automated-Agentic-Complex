import { expect, it } from 'vitest';
import type { AppInfo } from '../../src/bridge/appInfo';
import { logReport } from '../../src/pages/trace/logReport';

const INFO: AppInfo = { version: '1.4.0', build: '', buildGit: '', os: 'macOS 26.1.0', cores: 8, source: 'bundle', devCommit: '', devDirty: false, hookInstallSteps: [] };
/** The report of one line with these continuation lines. */
const report = (text: string, more: string[] = [], turn: string | null = null) =>
  logReport([{ source: 'agentd', off: 0, at: Date.UTC(2026, 10, 23), level: 'err', text, more, turn }], INFO);

it.each([
  ['open /Users/alice/Library/x', 'alice'],
  ["read /Users/O'Neil/file.txt", 'Neil'],
  ['read /Users/Jane Doe/Library/x', 'Doe'],
  ['config=C:\\Users\\Bob\\AppData\\config.json', 'Bob'],
  ['open C:\\Users\\Alice Smith\\Documents\\x', 'Smith'],
  ['path=D:/Users/Carol/Documents/file.txt', 'Carol'],
  [JSON.stringify({ path: 'C:\\Users\\Alice\\Desktop\\a.txt' }), 'Alice'],
  ['Authorization: Bearer abc123', 'abc123'],
  ['token eyJhbGciOiJIUzI1NiJ9.e30.ZRrHA1JJJW8opsbCGfG_HACGpVUMN_a9IV7pAx_Zmeo', 'ZRrHA1'],
  ['openai sk-proj-1234567890abcdef1234567890', '1234567890'],
  ['google AIzaSyD1234567890abcdef1234567890abc', '1234567890'],
  ['gh ghp_1234567890abcdef1234567890abcdef1234', '1234567890'],
  ['slack xoxb-1234567890-1234567890-abcdef123456', 'abcdef'],
  ['xai-123456789012345678901', '1234567890'],
  ['api_key=syntheticProviderKey123456789', 'synthetic'],
  ['{"password":"hunter2-very-secret"}', 'hunter2'],
  ['password="correct horse battery staple"', 'staple'],
  ["{'token': 'abc def'}", 'def'],
  ['{"secret": "a\\"b c"}', 'b c'],
])('a copied log line keeps no name or secret: %s', (text, secret) => {
  expect(report(text)).not.toContain(secret);
  expect(report('failed', [text])).not.toContain(secret);
});

it('a token on the line after its header, or read as the turn, is no exception', () => {
  expect(report('request headers:', ['  Authorization: Bearer', '    s3cr3tOpaqueTokenValue123456'])).not.toContain('s3cr3t');
  expect(report('step done', [], 'sk-12345678901234567890')).not.toContain('sk-1234');
});

it('keeps the words a fix needs', () => {
  const out = report('request failed for /Users/alice/work code=rate_limited trace_id=9f3a77 {"model": "gpt-5"}');
  for (const word of ['/work', 'code: rate_limited', 'trace_id: 9f3a77', '{"model": "gpt-5"}']) expect(out).toContain(word);
});
