import { describe, expect, it, test } from 'vitest';
import { composeHealth } from '../../src/domain/adapt';
import { ttsText, voiceBaseOffer, voiceLamp, voiceShort, voiceState, voiceText } from '../../src/domain/voiceState';
import type { WireDiagConnections, WireVoice } from '../../src/domain/wire';
import { WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { diagView } from '../../src/pages/settings/diag';

type Tts = WireDiagConnections['tts'];

const tts = (state: WireVoice['state'], retry_after_s: number | null = null): Tts =>
  ({ configured: true, result: null, at: null, token_set: false, provider: 'remote-ws', state, reason: null, retry_after_s,
    processes: { server: null, sidecar: null }, breeze_model: null, unloaded: false });

const connections = (t: Tts): WireDiagConnections => ({
  agentd: { started_at: '2026-10-31T00:00:00Z', epoch: null },
  tts: t,
  browser: { last_message_at: null },
  avatar: { speech_readers: 0, heartbeat_at: null },
});

const wire = (state: WireVoice['state'], retry_after_s: number | null = null): WireVoice => ({ provider: 'remote-ws', state, reason: null, retry_after_s });

describe('voiceState', () => {
  it('passes retry_after_s through as retryAfterS', () => {
    expect(voiceState(tts('unreachable', 42.5))).toEqual({ state: 'unreachable', retryAfterS: 42.5, reason: null });
    expect(composeHealth('connected', null, null, { connections: connections(tts('unreachable', 7)) }).voice.retryAfterS).toBe(7);
    expect(diagView({ connections: connections(tts('unreachable', 7)) }).voice?.retryAfterS).toBe(7);
  });

  it('notes a build without a voice only for provider none and not_configured', () => {
    expect(diagView({ connections: connections(WIRE_TTS.off) }).voiceNone).toBe(true);
    expect(diagView({ connections: connections({ ...WIRE_TTS.off, reason: 'start_failed' }) }).voiceNone).toBe(false);
    expect(diagView({ connections: connections(WIRE_TTS.ready) }).voiceNone).toBe(false);
  });
});

describe('voiceText', () => {
  it('an off voice that was configured says it failed to start and why; an unreachable one says what the TTS answered', () => {
    expect(voiceText('off', null, 'not_configured')).toBe('未配置');
    expect(voiceText('off', null, 'start_failed')).toBe('启动失败：语音模块启动失败');
    expect(voiceText('off', null, 'secret_store_unavailable')).toBe('启动失败：系统凭据存储无法访问');
    expect(voiceText('unreachable', null, 'http_401')).toBe('无法连接：令牌无效');
    expect(voiceText('unreachable', 9, 'probe:http_503')).toBe('无法连接：服务暂不可用或模型未就绪 │ 9 秒后可重试');
    expect(voiceText('unreachable', null, 'connection_lost')).toBe('无法连接：连接断开');
    expect(voiceText('unreachable', null, 'base_failed:download:gsv-ar-q8.gguf')).toBe('无法连接：底模下载失败');
    expect(voiceText('unreachable', null, 'base_failed:import_missing:3')).toBe('无法连接：目录缺少 3 个底模文件');
    expect(voiceState(wire('off')).reason).toBeNull();
    expect(voiceState({ ...wire('off'), reason: 'start_failed' }).reason).toBe('start_failed');
  });

  it('Breeze without a model says where to get one, which it does not for a missing engine', () => {
    const absent = { state: 'off', retryAfterS: null, reason: 'breeze_model_absent' } as const;
    expect(voiceText('off', null, 'breeze_model_absent')).toBe('尚未安装 Breeze 语音模型，请在「功能 › 语音」中下载或导入');
    expect(voiceLamp(absent, null)).toEqual(['waiting', '尚未安装 Breeze 语音模型，请在「功能 › 语音」中下载或导入']);
    expect(voiceShort('off', 'breeze_model_absent')).toBe('未下载模型');
    expect(voiceLamp({ ...absent, reason: 'not_configured:breeze_cpp' }, null)).toEqual(['broken', '不支持：Breeze 语音引擎未安装或文件不完整']);
  });
});

test('an absent base model waits for the user: 底模未下载, short 未下载底模, and settings read its size and sources', () => {
  const absent = voiceState(WIRE_TTS_LOCAL.base_absent);
  expect(voiceLamp(absent, null)).toEqual(['waiting', '底模未下载']);
  expect(voiceText('cold', null, 'base_absent')).toBe('底模未下载');
  expect(ttsText('base_absent')).toBe('底模未下载');
  expect(ttsText('base_downloading')).toBe('底模下载中');
  expect(voiceShort('cold', 'base_absent')).toBe('未下载底模');
  expect(diagView({ connections: connections(WIRE_TTS_LOCAL.base_absent) }).voiceBaseAsk).toBe('约 2.6 GB，来自 GitHub、Hugging Face');
  expect(diagView({ connections: connections(WIRE_TTS_LOCAL.base_downloading) }).voiceBaseAsk).toBeNull();
  expect(voiceBaseOffer(816_491_744, ['huggingface.co', 'example.org'])).toBe('约 816 MB，来自 Hugging Face、example.org');
});
