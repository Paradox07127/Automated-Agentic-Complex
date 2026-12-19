// A feature card's state: off, waiting for the restart, a permission, a prerequisite, the account or a service missing, usable,
// or unknown while agentd does not answer.
import { describe, expect, it } from 'vitest';
import type { PermissionKind } from '../../src/bridge';
import type { RuntimeService } from '../../src/bridge/runtimeSnapshot';
import { featureState, type AgentdPlugin, type FeatureInput } from '../../src/pages/settings/featureState';
import { DEFAULT_PLUGINS, type PluginState } from '../../src/shell/plugins';
import i18next from '../../src/i18n';

const ok = (over: Partial<AgentdPlugin> = {}): AgentdPlugin => ({ running: true, state: 'usable', account: null, services: {}, ...over });
const granted = (...denied: PermissionKind[]) =>
  (['accessibility', 'screenRecording', 'microphone', 'browserAutomation'] as const).map((kind) => ({ kind, state: denied.includes(kind) ? ('denied' as const) : ('granted' as const) }));
const ALL = Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((id) => [id, true])) as PluginState;
const runs = (over: Partial<PluginState>): PluginState => ({ ...ALL, ...over });
const on = (over: Partial<FeatureInput> = {}): FeatureInput => ({ saved: true, plugins: ALL, agentd: ok(), perms: granted(), runtimeServices: {}, ...over });
const url = (reachable: boolean): RuntimeService => ({ mode: 'url', state: null, pid: null, detail: null, reachable });

describe('featureState', () => {
  it('a: is off while its switch is not saved on, whatever else is missing', () => {
    expect(featureState('screen_awareness', on({ saved: false, perms: granted('accessibility'), agentd: 'offline' })).state).toBe('off');
  });

  it('b: waits for the restart while saved on and not yet run', () => {
    expect(featureState('daily_brief', on({ plugins: runs({ daily_brief: false }) })).state).toBe('restart');
  });

  it('c: lists each permission it needs and lacks; one the platform has not got is not missing', () => {
    const f = featureState('screen_awareness', on({ perms: [...granted('screenRecording', 'accessibility').filter((p) => p.kind !== 'browserAutomation'), { kind: 'browserAutomation', state: 'unsupported' }] }));
    expect(f.state).toBe('missing_permission');
    expect(f.missing.sort()).toEqual(['accessibility', 'screenRecording']);
    expect(featureState('screen_awareness', on({ perms: [...granted().filter((p) => p.kind !== 'browserAutomation'), { kind: 'browserAutomation', state: 'unsupported' }] })).state).toBe('usable');
  });

  it('d: names the prerequisite none of whose `a|b` parts runs', () => {
    const f = featureState('personal_agent', on({ plugins: runs({ light_ai: false, harness_bridge: false }), agentd: ok({ state: 'missing_prerequisite' }) }));
    expect(f).toEqual({ state: 'missing_prerequisite', missing: ['light_ai|harness_bridge'], why: '需要先开启：AI 对话 或 外部内核接入' });
  });

  it('links control to the collaboration credential only when that is its model source', () => {
    const f = featureState('computer_use', on({ agentd: ok({ state: 'missing_account',
      account: { ready: false, error: 'missing_api_key', source: 'screen_live' } }) }));
    expect(f.missing).toEqual(['screen_live']);
    expect(f.why).toContain('协作专用');
  });

  it('e: says why the account is not ready in the kernel error text', () => {
    const f = featureState('light_ai', on({ agentd: ok({ state: 'missing_account', account: { ready: false, error: 'pi_connection_missing' } }) }));
    expect(f.state).toBe('missing_account');
    expect(f.why).toBe('尚未配置模型连接，请前往「设置 › AI 引擎」填写 API Key');
  });

  it('f: names a service agentd finds missing, or one agentd cannot tell about that the shell sees down', () => {
    const motion = featureState('motion_generation', on({ agentd: ok({ state: 'missing_service', services: { motion: { state: 'unavailable', reason: 'no_service' } } }) }));
    expect(motion).toEqual({ state: 'missing_service', missing: ['motion'], why: '动作生成服务未连接' });
    const voice = featureState('voice', on({ agentd: ok({ services: { tts: { state: 'degraded', reason: 'unreachable' } } }) }));
    expect(voice.state).toBe('missing_service');
    const mocap = (reachable: boolean) =>
      featureState('motion_capture', on({ agentd: ok({ services: { mocap: { state: 'unknown', reason: null } } }), runtimeServices: { mocap: url(reachable) } })).state;
    expect(mocap(false)).toBe('missing_service');
    expect(mocap(true)).toBe('usable');
  });

  it('g: is usable with all it needs', () => {
    expect(featureState('voice', on({ agentd: ok({ services: { tts: { state: 'ready', reason: null }, tts_api: { state: 'unused', reason: null } } }) }))).toEqual({ state: 'usable', missing: [], why: null });
  });

  it('is unknown, never usable, while agentd does not answer', () => {
    expect(featureState('daily_brief', on({ agentd: 'offline' }))).toEqual({ state: 'unknown', missing: [], why: '后台服务未连接' });
  });

  it('is unknown, never usable, while agentd says off or a prerequisite missing that the shell sees on and running', () => {
    expect(featureState('screen_reading', on({ agentd: ok({ state: 'off' }) })).state).toBe('unknown');
    expect(featureState('daily_brief', on({ agentd: ok({ state: 'missing_prerequisite' }) })).state).toBe('unknown');
  });

  it('names the missing key of the screen-sharing plug-in itself', () => {
    const f = featureState('screen_live', on({ agentd: ok({ state: 'missing_account', account: { ready: false, error: 'missing_api_key', source: 'kernel' } }) }));
    expect(f.state).toBe('missing_account');
    expect(f.why).toBe(i18next.t('settingsGroups:liveScreen.key'));
  });
});
