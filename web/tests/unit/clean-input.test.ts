import { describe, expect, it } from 'vitest';
import { cleanApiUrl, cleanDomain, cleanModelId, cleanPath, cleanSecret } from '../../src/pages/settings/cleanInput';

describe('cleanInput', () => {
  it('cleans pasted secrets without touching valid base64 or multiline values', () => {
    expect(cleanSecret('\ufeffAuthorization: Bearer "sk-abc123"')).toBe('sk-abc123');
    expect(cleanSecret('export DEEPSEEK_API_KEY="sk-abc123";')).toBe('sk-abc123');
    expect(cleanSecret('DEEPSEEK_API_KEY=sk-abc123')).toBe('sk-abc123');
    expect(cleanSecret('“sk-abc123”,')).toBe('sk-abc123');
    expect(cleanSecret('dXNlcjpwYXNz==')).toBe('dXNlcjpwYXNz==');
    expect(cleanSecret('sk-1\nsk-2')).toBe('sk-1\nsk-2');
  });

  it('cleans API URLs per service kind while preserving bad URLs for validation', () => {
    expect(cleanApiUrl('127.0.0.1:11434/v1/chat/completions/', 'llm')).toBe('http://127.0.0.1:11434/v1');
    expect(cleanApiUrl('api.example.com/v1/responses', 'openai')).toBe('https://api.example.com/v1');
    expect(cleanApiUrl('https://api.anthropic.com/v1/messages', 'anthropic')).toBe('https://api.anthropic.com');
    expect(cleanApiUrl('https://relay.example/one/v1/', 'anthropic')).toBe('https://relay.example/one/v1');
    expect(cleanApiUrl('https://api.example.com/v1/audio/speech', 'tts_openai')).toBe('https://api.example.com');
    expect(cleanApiUrl('http://127.0.0.1:8888/search/', 'searxng')).toBe('http://127.0.0.1:8888');
    expect(cleanApiUrl('127.0.0.1:6199/ws', 'onebot')).toBe('ws://127.0.0.1:6199/ws');
    expect(cleanApiUrl('bot.example.com/ws', 'onebot')).toBe('wss://bot.example.com/ws');
    expect(cleanApiUrl('ftp://127.0.0.1/v1', 'llm')).toBe('ftp://127.0.0.1/v1');
    expect(cleanApiUrl('http://remote.example/v1', 'llm')).toBe('http://remote.example/v1');
  });

  it('cleans model IDs, domains, and local paths', () => {
    expect(cleanModelId(' \u200b`deepseek-flash`, ')).toBe('deepseek-flash');
    expect(cleanDomain('https://Mail.Example.com/inbox?a=1#x')).toBe('mail.example.com');
    expect(cleanDomain('*.sub.example.com.')).toBe('sub.example.com');
    expect(cleanDomain('http://[::1]:8080/path')).toBe('[::1]');
    expect(cleanDomain('[::1]')).toBe('[::1]');
    expect(cleanPath(' \u200b"/opt/models/tts" ')).toBe('/opt/models/tts');
    expect(cleanPath('“C:\\Models\\tts”')).toBe('C:\\Models\\tts');
  });
});
