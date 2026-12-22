import { describe, expect, it } from 'vitest';
import type { AppInfo } from '../../src/bridge/appInfo';
import { isoWithOffset } from '../../src/domain/units';
import { logReport, redactLogText } from '../../src/pages/trace/logReport';
import type { LogLine } from '../../../protocol/ui-bridge/shell.mts';

const INFO: AppInfo = {
  version: '1.4.0',
  build: '20261120.100',
  buildGit: 'abc1234',
  os: 'macOS 26.1.0',
  loadAverage: 1,
  cores: 8,
  source: 'bundle',
  devCommit: '',
  devDirty: false,
  devUiHash: '',
  devAgentdHash: '',
  hookInstallSteps: [],
};

const AT = Date.UTC(2026, 10, 23, 6, 2, 11, 123);
const line = (p: Partial<LogLine>): LogLine => ({ source: 'agentd', off: 0, at: AT, level: 'err', text: '', more: [], turn: null, ...p });

describe('logReport redaction', () => {
  it('redacts macOS and Windows home-directory usernames', () => {
    expect(redactLogText('open /Users/alice/Library/Application Support/app/config.json')).toBe(
      'open /Users/<user>/Library/Application Support/app/config.json',
    );
    expect(redactLogText('config=C:\\Users\\Bob\\AppData\\Roaming\\Agentic Complex\\config.json')).toBe(
      'config=C:\\Users\\<user>\\AppData\\Roaming\\Agentic Complex\\config.json',
    );
    expect(redactLogText('path=D:/Users/Carol/Documents/file.txt')).toBe(
      'path=D:/Users/<user>/Documents/file.txt',
    );
  });

  it('redacts Bearer tokens, API keys, and JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayload12345';
    expect(redactLogText('Authorization: Bearer secret_token_value_12345')).toBe('Authorization: Bearer [REDACTED]');
    expect(redactLogText(`Authorization: Bearer ${jwt}`)).toBe('Authorization: Bearer [REDACTED]');
    expect(redactLogText(`jwt=${jwt}`)).toBe('jwt=[REDACTED]');
    expect(redactLogText('openai=sk-proj-1234567890abcdef1234567890')).toBe('openai=[REDACTED]');
    expect(redactLogText('google=AIzaSyD1234567890abcdef1234567890abc')).toBe('google=[REDACTED]');
    expect(redactLogText('gh=ghp_1234567890abcdef1234567890abcdef1234')).toBe('gh=[REDACTED]');
    expect(redactLogText('slack=xoxb-1234567890-1234567890-abcdef123456')).toBe('slack=[REDACTED]');
  });

  it('applies redaction to both main line text and continuation lines while keeping error codes and trace ids', () => {
    const out = logReport(
      [
        line({
          text: 'request failed for /Users/alice/work code=rate_limited trace_id=9f3a77',
          more: [
            'Authorization: Bearer my-secret-token-value',
            'api_key=sk-ant-api03-1234567890abcdef1234567890',
            'at C:\\Users\\Alice\\app\\main.js:12',
          ],
        }),
      ],
      INFO,
    );
    expect(out).toContain('/Users/<user>/work');
    expect(out).toContain('Authorization: Bearer [REDACTED]');
    expect(out).toContain('api_key=[REDACTED]');
    expect(out).toContain('C:\\Users\\<user>\\app\\main.js:12');
    expect(out).toContain('code: rate_limited');
    expect(out).toContain('trace_id: 9f3a77');
    expect(out).not.toContain('alice');
    expect(out).not.toContain('Alice');
    expect(out).not.toContain('my-secret-token-value');
    expect(out).not.toContain('sk-ant-api03');
  });

  it('redacts the username in a JSON-escaped Windows path', () => {
    const out = redactLogText(JSON.stringify({ path: 'C:\\Users\\Alice\\Desktop\\a.txt' }));
    expect(out).not.toContain('Alice');
    expect(out).toContain('<user>');
    expect(redactLogText('open C:\\Users\\Alice\\Desktop\\a.txt')).toBe('open C:\\Users\\<user>\\Desktop\\a.txt');
  });

  it('redacts whole usernames that contain spaces or apostrophes', () => {
    expect(redactLogText("read /Users/O'Neil/file.txt")).toBe('read /Users/<user>/file.txt');
    expect(redactLogText('read /Users/Jane Doe/Library/x')).toBe('read /Users/<user>/Library/x');
    expect(redactLogText('open C:\\Users\\Alice Smith\\Documents\\x')).toBe('open C:\\Users\\<user>\\Documents\\x');
    expect(redactLogText('C:/Users/Alice Smith/Documents')).toBe('C:/Users/<user>/Documents');
  });

  it('redacts the values of named credential fields and xAI keys', () => {
    expect(redactLogText('api_key=syntheticProviderKey123456789')).toBe('api_key=[REDACTED]');
    expect(redactLogText('x-api-key: xai-123456789012345678901')).toBe('x-api-key: [REDACTED]');
    expect(redactLogText('key sk-ant-api03-abcdefghijklmnopqrstuvwxyz')).toBe('key [REDACTED]');
  });

  it('redacts quoted credential fields and whole quoted values', () => {
    expect(redactLogText('{"api_key": "sk_live_abcdefghij"}')).not.toContain('sk_live_abcdefghij');
    expect(redactLogText('{"password":"hunter2-very-secret"}')).not.toContain('hunter2');
    const spaced = redactLogText('password="correct horse battery staple"');
    for (const word of ['horse', 'battery', 'staple']) expect(spaced).not.toContain(word);
    const single = redactLogText("{'token': 'abc def'}");
    expect(single).not.toContain('abc');
    expect(single).not.toContain('def');
    expect(redactLogText('{"secret": "a\\"b c"}')).not.toContain('b c');
    expect(redactLogText('{"model": "gpt-5", "status": "ok"}')).toBe('{"model": "gpt-5", "status": "ok"}');
  });

  it('redacts short Bearer tokens and JWTs with a non-object payload', () => {
    expect(redactLogText('Authorization: Bearer abc123')).toBe('Authorization: Bearer [REDACTED]');
    expect(redactLogText('token eyJhbGciOiJIUzI1NiJ9.e30.ZRrHA1JJJW8opsbCGfG_HACGpVUMN_a9IV7pAx_Zmeo')).toBe('token [REDACTED]');
  });

  it('redacts a Bearer token that a continuation line splits from its header', () => {
    const out = logReport([line({ text: 'request headers:', more: ['  Authorization: Bearer', '    s3cr3tOpaqueTokenValue123456'] })], INFO);
    expect(out).not.toContain('s3cr3tOpaqueTokenValue123456');
  });

  it('redacts a secret in the turn the host read from the line', () => {
    const out = logReport([line({ text: 'step turn_id=sk-12345678901234567890 done', turn: 'sk-12345678901234567890' })], INFO);
    expect(out).not.toContain('sk-12345678901234567890');
  });
});

describe('logReport folding', () => {
  it('folds only lines alike in continuation and day, under the last one\'s time as the list shows it', () => {
    const apart = logReport([line({ text: 'boom', more: ['at a'] }), line({ text: 'boom', more: ['at b'] })], INFO);
    expect(apart).not.toContain('×2');
    expect(apart).toContain('at a');
    expect(apart).toContain('at b');
    const night = new Date(2026, 10, 23, 23, 59).getTime();
    expect(logReport([line({ text: 'x', at: night }), line({ text: 'x', at: night + 120_000 })], INFO)).not.toContain('×2');
    const same = logReport([line({ text: 'x' }), line({ text: 'x', at: AT + 1000 })], INFO);
    expect(same).toContain('×2');
    expect(same).toContain(isoWithOffset(AT + 1000));
  });
});
