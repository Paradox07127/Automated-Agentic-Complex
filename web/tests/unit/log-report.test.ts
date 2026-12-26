import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { AppInfo } from '../../src/bridge/appInfo';
import { logReport } from '../../src/pages/trace/logReport';

const INFO: AppInfo = { version: '1.4.0', build: '', buildGit: '', os: 'macOS 26.1.0', cores: 8, hookInstallSteps: [] };
/** The report of one line with these continuation lines. */
const report = (text: string, more: string[] = []) =>
  logReport([{ source: 'agentd', off: 0, at: Date.UTC(2026, 10, 23), level: 'err', text, more, turn: null }], INFO);

it.each([
  ['open /Users/alice/Library/x', 'alice'],
  ["read /Users/O'Neil/file.txt", 'Neil'],
  ['read /Users/Jane Doe/Library/x', 'Doe'],
  ['config=C:\\Users\\Bob\\AppData\\config.json', 'Bob'],
  ['open C:\\Users\\Alice Smith\\Documents\\x', 'Smith'],
  ['path=D:/Users/Carol/Documents/file.txt', 'Carol'],
  [JSON.stringify({ path: 'C:\\Users\\Alice\\Desktop\\a.txt' }), 'Alice'],
  ['Authorization: Bearer abc123', 'abc123'],
  ['api_key=syntheticProviderKey123456789', 'synthetic'],
  ['API Key = "sample fields 42"', 'sample'],
  ['passphrase="sample phrase 42"', 'phrase 42'],
  ['账户密码：SampleOnly42', 'SampleOnly'],
  ['APIキー：SampleOnly42', 'SampleOnly'],
  ['密码：“SampleOnly42”，请重试', 'SampleOnly'],
  ['{"アクセストークン":"SampleOnly42"}', 'SampleOnly'],
  ['{"password":"hunter2-very-secret"}', 'hunter2'],
  ['password="correct horse battery staple"', 'staple'],
  ["{'token': 'abc def'}", 'def'],
  ['{"secret": "a\\"b c"}', 'b c'],
])('a copied log line keeps no name or secret: %s', (text, secret) => {
  expect(report(text)).not.toContain(secret);
  expect(report('failed', [text])).not.toContain(secret);
});

/** agentd and the shell hide the same sample keys. */
const KEYS = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/redaction-cases.json'), 'utf8')) as { keys: string[] }).keys;

it('a copied log line keeps no key of any provider', () => {
  for (const key of KEYS) expect(report(`use ${key} now`)).toContain('\nuse [REDACTED] now');
});

it('a token on the line after its header is no exception', () => {
  expect(report('request headers:', ['  Authorization: Bearer', '    s3cr3tOpaqueTokenValue123456'])).not.toContain('s3cr3t');
});

it.each(['访问令牌：已过期，请重新登录后再试', 'パスワード：入力してください'])('keeps a sentence after a Chinese or Japanese label: %s', (line) => {
  expect(report(line)).toContain(line);
});

it('keeps the words a fix needs', () => {
  const out = report('pplx-api-client-for-python request failed for /Users/alice/work code=rate_limited trace_id=9f3a77 {"model": "gpt-5"}');
  for (const word of ['pplx-api-client-for-python', '/work', 'code=rate_limited', 'trace_id=9f3a77', '{"model": "gpt-5"}']) expect(out).toContain(word);
});
