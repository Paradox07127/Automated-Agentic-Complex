// 外部数据流向 says what leaves the computer; each reading it leaves out must not be sent.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView } from '../../src/pages/settings/ctx';
import type { Vals } from '../../src/pages/settings/fields';
import type { Native } from '../../src/pages/settings/native';
import { OutboundPlate } from '../../src/pages/settings/Outbound';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { SettingsHost, type SettingsHostProps } from './settingsHarness';

let native: Native;
beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const QUIET = { kernel: 'codex', wintext: false, web: false, typing: false, shot: false, bgshot: false, agent_sessions: false, grain: 'focused', mask: true, voiceProvider: 'gsv_cpp' };
const plate = () => within(screen.getByRole('region', { name: '外发总览' }));
const node = (name: RegExp) => plate().getByRole('button', { name }).getAttribute('aria-label');

/** The plate with only these plug-ins running and saved on; returns the readings it says are sent, and where. */
function sent(ids: PluginId[], vals: Vals = {}, over: Partial<SettingsHostProps> = {}) {
  cleanup();
  const on = Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), ids.includes(p.id)]));
  setPlugins(on);
  render(
    <SettingsHost native={{ ...native, saved: { ...native.saved, ...on, ...QUIET, ...vals } as Native['saved'] }} {...over}>
      <OutboundPlate />
    </SettingsHost>,
  );
  return plate().queryAllByRole('button', { name: /：送到.+，前往设置$/ }).map((b) => b.getAttribute('aria-label')!.replace('，前往设置', ''));
}

const WINDOW = '窗口标题和文字：送到模型服务';
const SHOT = '截图：送到模型服务';
const ACTIVITY = '活动类别、今日使用时长和常用应用名：送到模型服务';
const ALL_ON = { wintext: true, web: true, typing: true, shot: true, bgshot: true, agent_sessions: true };

it('lists each reading that leaves the computer, by the features that run and their switches', () => {
  for (const [ids, vals, want] of [
    [[], ALL_ON, []],
    [['screen_reading'], {}, [WINDOW]],
    [['computer_use'], { shot: true }, [WINDOW, SHOT]],
    [['screen_awareness'], { shot: true }, [ACTIVITY]],
    [['screen_awareness'], { bgshot: true }, [ACTIVITY, '后台截图：送到模型服务']],
    [['screen_awareness'], { wintext: true, grain: 'status' }, [ACTIVITY]],
    [['screen_reading', 'screen_awareness'], { shot: true, web: true }, [WINDOW, '网页正文：送到模型服务', SHOT, ACTIVITY]],
    [['coding_sessions'], { agent_sessions: true }, ['智能体会话记录：送到模型服务']],
    [['screen_live'], {}, ['共享画面和确认发送的文字：送到协作模型']],
    [['voice'], { voiceProvider: 'openai_speech' }, ['语音（送去合成的文字）：送到语音合成服务']],
  ] as Array<[PluginId[], Vals, string[]]>)
    expect(sent(ids, vals).sort(), `${ids.join()} ${JSON.stringify(vals)}`).toEqual([...want].sort());
});

it('sends screenshots where the system has no screen recording permission, and none where it is refused', () => {
  const shots = (state: 'unsupported' | 'denied') => sent(['computer_use'], { shot: true }, { perms: PERMISSIONS.map((p) => (p.kind === 'screenRecording' ? { ...p, state } : p)) });
  expect(shots('unsupported')).toContain(SHOT);
  expect(shots('denied')).not.toContain(SHOT);
});

it('says a service stays on this computer only when the one that runs does, not one picked and not applied', () => {
  sent(['voice'], { voiceProvider: 'breeze_cpp' });
  expect(node(/^语音合成服务：/)).toContain('本机，不外发');
  sent(['voice'], { voiceProvider: 'openai_speech' });
  expect(node(/^语音合成服务：/)).not.toContain('本机，不外发');
  const local = { kernel: 'pi', acct: 'local_no_auth' };
  sent(['light_ai'], local);
  expect(node(/^模型服务：/)).toContain('本机，不外发');
  sent(['light_ai'], {}, { runtime: runtimeView(WIRE_RUNTIME), init: { draft: local } });
  expect(node(/^模型服务：/)).not.toContain('本机，不外发');
});

it('applies every draft with the bottom bar, and none while the backend is off', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  const bar = (agentdOff: boolean) => (
    <SettingsHost native={native} runtime={runtimeView(WIRE_RUNTIME)} init={{ draft: { maxCost: 2, kernel: 'pi' } }} agentdOff={agentdOff}>
      <ApplyBar />
    </SettingsHost>
  );
  const apply = () => act(async () => void fireEvent.click(screen.getByRole('button', { name: '应用' })));
  render(bar(true));
  await apply();
  expect(request).not.toHaveBeenCalled();
  cleanup();
  render(bar(false));
  await apply();
  expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', expect.objectContaining({ max_budget_usd: 2, backend: 'pi' }), undefined);
});
