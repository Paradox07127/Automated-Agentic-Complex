import { describe, expect, it } from 'vitest';
import { composeHealth } from '../../src/domain/adapt';
import { ttsText, voiceInterface, voiceLamp, voiceShort, voiceSource, voiceState, voiceText, VOICE_INTERFACES, VOICE_PROVIDERS } from '../../src/domain/voiceState';
import type { WireDiagConnections, WireVoice } from '../../src/domain/wire';
import { WIRE_TTS, WIRE_TTS_LOCAL } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { issuesOf } from '../../src/pages/diag/status';
import type { WireCapabilities } from '../../src/pages/diag/wire';
import { diagView } from '../../src/pages/settings/diag';

type Tts = WireDiagConnections['tts'];

const tts = (state: WireVoice['state'], retry_after_s: number | null = null): Tts =>
  ({ configured: true, result: null, at: null, token_set: false, provider: 'remote-ws', state, reason: null, retry_after_s,
    processes: { server: null, sidecar: null }, breeze_model: null, unloaded: false });

const connections = (t: Tts): WireDiagConnections => ({
  agentd: { started_at: '2026-10-31T00:00:00Z', epoch: 1 },
  tts: t,
  browser: { last_message_at: null },
  avatar: { speech_readers: 0, heartbeat_at: null },
});

const wire = (state: WireVoice['state'], retry_after_s: number | null = null): WireVoice => ({ provider: 'remote-ws', state, reason: null, retry_after_s });

describe('voiceState', () => {
  it('passes retry_after_s through as retryAfterS', () => {
    expect(voiceState(tts('unreachable', 42.5))).toEqual({ state: 'unreachable', retryAfterS: 42.5, reason: null });
    expect(composeHealth('connected', null, null, { connections: connections(tts('unreachable', 7)) }).voice.retryAfterS).toBe(7);
    expect(diagView({ ...DIAG_STATE, connections: connections(tts('unreachable', 7)) }).voice?.retryAfterS).toBe(7);
  });

  it('notes a build without a voice only for provider none and not_configured', () => {
    expect(diagView({ ...DIAG_STATE, connections: connections(WIRE_TTS.off) }).voiceNone).toBe(true);
    expect(diagView({ ...DIAG_STATE, connections: connections({ ...WIRE_TTS.off, reason: 'start_failed' }) }).voiceNone).toBe(false);
    expect(diagView({ ...DIAG_STATE, connections: connections(WIRE_TTS.ready) }).voiceNone).toBe(false);
  });
});

describe('voiceText', () => {
  it('an off voice that was configured says it failed to start and why; an unreachable one says what the TTS answered', () => {
    expect(voiceText('off', null, 'not_configured')).toBe('未配置');
    expect(voiceText('off', null, 'start_failed')).toBe('启动失败：语音模块启动失败');
    expect(voiceText('off', null, 'secret_store_unavailable')).toBe('启动失败：系统凭据存储无法访问');
    expect(voiceText('unreachable', null, 'http_401')).toBe('无法连接：语音服务拒绝了令牌，请在「功能 › 语音」检查令牌');
    expect(voiceText('unreachable', 9, 'probe:http_503')).toBe('无法连接：服务暂不可用或模型未就绪 │ 9 秒后可重试');
    expect(voiceText('unreachable', null, 'connection_lost')).toBe('无法连接：连接断开');
    expect(voiceText('unreachable', null, 'base_failed:download:gsv-ar-q8.gguf')).toBe('无法连接：底模下载失败');
    expect(voiceText('unreachable', null, 'base_failed:import_missing:3')).toBe('无法连接：目录缺少 3 个底模文件');
    expect(voiceText('unreachable', null, 'unreachable')).toBe('无法连接：语音服务没有响应，请确认它已启动、地址填写正确');
    expect(voiceText('unreachable', null, 'probe:unreachable')).toBe('无法连接：语音服务没有响应，请确认它已启动、地址填写正确');
    expect(voiceState(wire('off')).reason).toBeNull();
    expect(voiceState({ ...wire('off'), reason: 'start_failed' }).reason).toBe('start_failed');
  });

  it('a service that did not start or a failed or hung engine says so, in the same words as the diag page', () => {
    expect(voiceText('unreachable', null, 'ensure:timeout')).toBe('无法连接：语音服务未能启动');
    expect(voiceText('unreachable', null, 'ensure:ConnectionRefusedError')).toBe('无法连接：语音服务未能启动');
    expect(voiceText('unreachable', null, 'probe:engine_failed')).toBe('无法连接：语音引擎异常');
    expect(voiceText('unreachable', null, 'probe:engine_unresponsive')).toBe('无法连接：语音引擎无响应');
    for (const reason of ['ensure:timeout', 'probe:engine_failed', 'probe:engine_unresponsive']) {
      const [issue] = issuesOf({ items: { voice: { state: 'degraded', reason } } } as unknown as WireCapabilities);
      expect(issue?.detail).toBe(ttsText(reason));
    }
  });

  it('distinguishes missing models, downloads and a missing engine', () => {
    const idle = voiceLamp(voiceState(WIRE_TTS_LOCAL.base_absent), null);
    const running = voiceLamp(voiceState(WIRE_TTS_LOCAL.base_downloading), null);
    expect(idle[0]).toBe('waiting');
    expect(running[0]).toBe('waiting');
    expect(running[1]).not.toBe(idle[1]);
    const absent = { state: 'off', retryAfterS: null, reason: 'breeze_model_absent' } as const;
    expect(voiceText('off', null, 'breeze_model_absent')).toBe('尚未安装 Breeze 语音模型，请在「功能 › 语音」中下载或导入');
    expect(voiceLamp(absent, null)).toEqual(['waiting', '尚未安装 Breeze 语音模型，请在「功能 › 语音」中下载或导入']);
    expect(voiceShort('off', 'breeze_model_absent')).toBe('未下载模型');
    expect(voiceLamp({ ...absent, reason: 'not_configured:breeze_cpp' }, null)).toEqual(['broken', '不支持：Breeze 语音引擎未安装或文件不完整']);
  });

  it('an empty character library (agentd sends unsupported:no_voice) says no voice is set up', () => {
    expect(voiceLamp({ state: 'off', retryAfterS: null, reason: 'unsupported:no_voice' }, null)[1]).toBe('不支持：当前角色未配置声线');
  });
});

describe('voiceSource', () => {
  it.each([
    ['remote-ws', '口型同步接口'],
    ['local-gsv', 'GPT-SoVITS 接口 │ 应用内置'],
    ['gsv-api', 'GPT-SoVITS 接口'],
    ['openai-speech', 'OpenAI 兼容接口'],
    ['local-breeze', 'Breeze │ 应用内置'],
    ['breeze-api', 'Breeze 服务'],
    ['none', null],
  ] as const)('%s -> %s', (provider, label) => {
    expect(voiceSource(provider)).toBe(label);
  });
});

describe('voiceInterface', () => {
  it('reads Breeze built in and on a Breeze 服务 as the one Breeze interface, still named Breeze', () => {
    expect(voiceInterface('breeze_cpp')).toBe('breeze');
    expect(voiceInterface('breeze_api')).toBe('breeze');
    expect(VOICE_INTERFACES.find((i) => i.value === 'breeze')?.label).toBe('Breeze');
    expect(VOICE_PROVIDERS.filter((p) => p.value.startsWith('breeze')).map((p) => [p.value, p.label])).toEqual([['breeze_cpp', 'Breeze │ 应用内置'], ['breeze_api', 'Breeze 服务']]);
  });
});

it('an absent base model waits for the user: 底模未下载, short 未下载底模', () => {
  const absent = voiceState(WIRE_TTS_LOCAL.base_absent);
  expect(voiceLamp(absent, null)).toEqual(['waiting', '底模未下载']);
  expect(voiceText('cold', null, 'base_absent')).toBe('底模未下载');
  expect(ttsText('base_absent')).toBe('底模未下载');
  expect(ttsText('base_downloading')).toBe('底模下载中');
  expect(voiceShort('cold', 'base_absent')).toBe('未下载底模');
});
