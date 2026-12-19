import { describe, expect, it } from 'vitest';
import type { AppInfo } from '../../src/bridge/appInfo';
import type { LogLine } from '../../src/bridge/logs';
import { logReport, redactLogText } from '../../src/pages/trace/logReport';

const INFO: AppInfo = {
  version: '1.4.0',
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
});
